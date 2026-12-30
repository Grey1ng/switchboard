import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import {
  GitHubCliAdapter,
  LinearGraphqlAdapter,
  LocalSecretStore,
  createSwitchboardServer,
  runGit,
  type FetchLike,
  type GhRunner,
  type SwitchboardServerInstance,
} from '@switchboard/server';
import type {
  CliProviderId,
  ProviderInstallJob,
  ProviderInstallSpec,
  ProviderInstallVariant,
} from '@switchboard/contracts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_DIR = path.join(ROOT_DIR, 'apps', 'web', 'dist');
const ASSETS_DIR = path.join(ROOT_DIR, 'handoffs', 'assets');

const LINEAR_KEY = 'lin_api_browser_e2e_secret_9876543210';
const SERVER_TOKEN = 'sb-cp4-browser-e2e-token-0123456789';
const PROJECT_ID = 'p-cn';
const PROJECT_NAME = '中文项目_协作平台';
const REPO_DIR_NAME = '中文项目_协作平台';

const tempDirs: string[] = [];
let browser: Browser | null = null;
let context: BrowserContext | null = null;
let page: Page | null = null;
let staticServer: http.Server | null = null;
let server: SwitchboardServerInstance | null = null;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(
  cond: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
  label = 'condition',
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function resolveBrowserExecutable(): string {
  const candidates = [
    process.env.SWITCHBOARD_E2E_BROWSER,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((item): item is string => Boolean(item));
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  throw new Error(
    '未找到本机 Chrome / Edge 可执行文件，请通过环境变量 SWITCHBOARD_E2E_BROWSER 指定浏览器路径',
  );
}

async function assertFreshWebBuild(): Promise<void> {
  const indexHtml = path.join(DIST_DIR, 'index.html');
  if (!fsSync.existsSync(indexHtml)) {
    throw new Error('未找到 apps/web/dist/index.html，请先执行 pnpm -r build 构建最新前端产物');
  }
  const assetsDir = path.join(DIST_DIR, 'assets');
  const files = (await fs.readdir(assetsDir)).filter((name) => name.endsWith('.js'));
  let combined = '';
  for (const file of files) {
    combined += await fs.readFile(path.join(assetsDir, file), 'utf8');
  }
  for (const marker of [
    'simple-workbench',
    'dispatch-progress-panel',
    'settings-advanced-section',
    'issue-pr-view',
    'floating-tool-rail',
    'sidebar-project-tree',
    'coordinator-caption',
    'coordinator-model-picker-trigger',
    'brand-mark',
    'desktop-window-controls',
    'desktop-update-card',
    'settings-app-update-card',
  ]) {
    if (!combined.includes(marker)) {
      throw new Error(
        `apps/web/dist 缺少最新构建标记「${marker}」，请先执行 pnpm -r build 重新构建前端产物`,
      );
    }
  }
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

async function startStaticServer(distDir: string): Promise<{ server: http.Server; origin: string }> {
  const normalizedRoot = path.resolve(distDir);
  const instance = http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      let relativePath = decodeURIComponent(requestUrl.pathname);
      if (relativePath === '/' || relativePath === '') relativePath = '/index.html';
      let filePath = path.resolve(normalizedRoot, `.${relativePath}`);
      if (!filePath.startsWith(normalizedRoot)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('forbidden');
        return;
      }
      let stat = await fs.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        filePath = path.join(normalizedRoot, 'index.html');
        stat = await fs.stat(filePath).catch(() => null);
      }
      if (!stat || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      fsSync.createReadStream(filePath).pipe(res);
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('internal error');
    }
  });
  await new Promise<void>((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', () => resolve());
  });
  const address = instance.address();
  if (!address || typeof address === 'string') {
    throw new Error('静态文件服务器未获得有效端口');
  }
  return { server: instance, origin: `http://127.0.0.1:${address.port}` };
}

async function closeHttpServer(instance: http.Server | null): Promise<void> {
  if (!instance) return;
  await new Promise<void>((resolve) => {
    instance.close(() => resolve());
    instance.closeAllConnections?.();
  });
}

function openPrPayload(prStatus: string, state: 'OPEN' | 'MERGED' | 'CLOSED' = 'OPEN') {
  const checks =
    prStatus === 'CHECKS_PENDING'
      ? [{ __typename: 'CheckRun', name: 'ci/build', status: 'IN_PROGRESS', conclusion: null }]
      : prStatus === 'CHECKS_FAILING'
        ? [
            { __typename: 'CheckRun', name: 'ci/build', status: 'COMPLETED', conclusion: 'SUCCESS' },
            { __typename: 'StatusContext', context: 'ci/e2e', state: 'FAILURE' },
          ]
        : prStatus === 'CHECKS_PASSING'
          ? [
              { __typename: 'CheckRun', name: 'ci/build', status: 'COMPLETED', conclusion: 'SUCCESS' },
              { __typename: 'StatusContext', context: 'ci/e2e', state: 'SUCCESS' },
            ]
          : [];
  return {
    number: 42,
    url: 'https://github.com/acme/demo/pull/42',
    state,
    title: '中文项目_协作平台 终审 PR',
    headRefName: 'collab/pr',
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    statusCheckRollup: checks,
  };
}

function linearEng142Node() {
  return {
    id: 'lin-uuid-142',
    identifier: 'ENG-142',
    title: 'Linear 导入：回写与状态同步',
    description: 'Linear 正文：打通外部需求上下文',
    url: 'https://linear.app/acme/issue/ENG-142',
    updatedAt: '2026-12-28T10:00:00.000Z',
    state: { name: 'Todo' },
    labels: { nodes: [{ name: 'backend' }] },
    assignee: { name: 'Alice' },
    team: { key: 'ENG' },
    children: { nodes: [{ identifier: 'ENG-143', title: '子问题：补充回调鉴权', state: { name: 'Todo' } }] },
    comments: {
      nodes: [
        { body: '评论上下文：注意保留中文日志', createdAt: '2026-12-28T09:30:00Z', user: { name: 'Bob' } },
      ],
    },
  };
}

function providerHealthList() {
  const checkedAt = new Date().toISOString();
  const acpProviders = ['agy', 'qoderclicn', 'qodercli', 'workbuddy', 'doubao'];
  const list = acpProviders.map((providerId) => ({
    providerId,
    available: true,
    version: providerId === 'agy' ? '1.6.4' : '1.0.0',
    acpSupported: true,
    runtimeKind: 'acp-cli',
    supportsCoordinator: true,
    checkedAt,
  }));
  list.push({
    providerId: 'trae',
    available: true,
    version: '1.0.0',
    acpSupported: false,
    runtimeKind: 'client-bridge',
    supportsCoordinator: false,
    checkedAt,
  });
  return list;
}

function readPngSize(filePath: string): { width: number; height: number } {
  const buffer = fsSync.readFileSync(filePath);
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function measureAlmaLayout(pageInstance: Page) {
  return pageInstance.evaluate(() => {
    const header = document.querySelector('header');
    const left = document.querySelector('[data-testid="scope-left"]');
    const right = document.querySelector('[data-testid="scope-right"]');
    const sidebar = document.querySelector('[data-testid="fleet-tree"]');
    const brand = document.querySelector('[data-testid="scope-brand"]');
    const more = document.querySelector('[data-testid="scope-more-menu-button"]');
    const settings = document.querySelector('[data-testid="scope-view-settings"]');
    const rail = document.querySelector('[data-testid="floating-tool-rail"]');
    if (!header || !left || !right || !sidebar || !brand || !more || !settings || !rail) {
      throw new Error('Alma 布局关键元素缺失');
    }
    const round = (value: number) => Math.round(value * 100) / 100;
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    const settingsRect = settings.getBoundingClientRect();
    const moreRect = more.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const sidebarRect = sidebar.getBoundingClientRect();
    const railRect = rail.getBoundingClientRect();
    return {
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      headerScrollWidth: header.scrollWidth,
      headerClientWidth: header.clientWidth,
      headerHeight: round(headerRect.height),
      headerRight: round(headerRect.right),
      sidebarWidth: round(sidebarRect.width),
      sidebarRight: round(sidebarRect.right),
      leftRight: round(leftRect.right),
      rightLeft: round(rightRect.left),
      settingsLeft: round(settingsRect.left),
      settingsRight: round(settingsRect.right),
      moreLeft: round(moreRect.left),
      moreRight: round(moreRect.right),
      railRight: round(railRect.right),
      railLeft: round(railRect.left),
      railTop: round(railRect.top),
      railBottom: round(railRect.bottom),
      overlapLeftRight: leftRect.right > rightRect.left,
      overlapSettingsMore: moreRect.right > settingsRect.left,
      railInsideViewport:
        railRect.left >= 0 &&
        railRect.right <= window.innerWidth &&
        railRect.top >= 0 &&
        railRect.bottom <= window.innerHeight,
    };
  });
}

describe('CP-4 Playwright 真浏览器端到端回归（真实服务端 + 真实 apps/web/dist + 本机 Chrome/Edge）', () => {
  afterEach(async () => {
    await page?.close().catch(() => undefined);
    page = null;
    await context?.close().catch(() => undefined);
    context = null;
    await browser?.close().catch(() => undefined);
    browser = null;
    await closeHttpServer(staticServer);
    staticServer = null;
    if (server) {
      await server.close().catch(() => undefined);
      server = null;
    }
    for (const dir of tempDirs.splice(0)) {
      await fs
        .rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
        .catch(() => undefined);
    }
  });

  it('中文路径项目→Alma 双主题→设置页 DPAPI 零明文→共享记忆 GFM→Issue&PR 全流程→断线重连增量补拉→1280/1600 零重叠→4 张 1600×1000 Alma 风格截图', async () => {
    await assertFreshWebBuild();
    const executablePath = resolveBrowserExecutable();

    // ---------- 1. 临时目录 + 含中文名称的真实 Git 仓库 + bare 远端 ----------
    const baseDir = await makeTempDir('sb-cp4-browser-');
    const repoDir = path.join(baseDir, REPO_DIR_NAME);
    const bareDir = path.join(baseDir, 'origin.git');
    const worktreeRoot = path.join(baseDir, 'wt-root');
    const memoryRootDir = path.join(baseDir, 'memory');
    const cacheDir = path.join(baseDir, 'cache');
    const dbPath = path.join(baseDir, 'db', 'events.sqlite');
    const secretFile = path.join(baseDir, 'secrets', 'credentials.dpapi.json');
    await fs.mkdir(repoDir, { recursive: true });

    await runGit(['init', '-b', 'main'], { cwd: repoDir });
    await runGit(['config', 'user.email', 'cp4-browser@switchboard.local'], { cwd: repoDir });
    await runGit(['config', 'user.name', 'Switchboard CP4 Browser'], { cwd: repoDir });
    await runGit(['config', 'core.autocrlf', 'false'], { cwd: repoDir });
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# 中文项目_协作平台 业务仓库\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'src', 'base.txt'), 'base v1\n', 'utf8');
    await runGit(['add', '.'], { cwd: repoDir });
    await runGit(['commit', '-m', 'chore: 初始化中文路径业务仓库'], { cwd: repoDir });
    await runGit(['init', '--bare', bareDir], { cwd: baseDir });
    await runGit(['remote', 'add', 'origin', bareDir], { cwd: repoDir });
    await runGit(['push', 'origin', 'main'], { cwd: repoDir });

    const secretStore = new LocalSecretStore({ filePath: secretFile });

    // ---------- 2. 100% 离线确定性 Linear / GitHub 替身 ----------
    const linearCalls: Array<{ query: string; variables: Record<string, unknown>; auth: string }> = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        query?: string;
        variables?: Record<string, unknown>;
      };
      const query = body.query ?? '';
      const auth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
      linearCalls.push({ query, variables: body.variables ?? {}, auth });
      if (query.includes('SwitchboardTestConnection')) {
        return new Response(
          JSON.stringify({
            data: {
              viewer: { id: 'viewer-1', name: 'Grey1ng', email: 'grey1ng@example.com' },
              teams: { nodes: [{ id: 't-eng', key: 'ENG', name: 'Engineering' }] },
            },
          }),
          { status: 200 },
        );
      }
      if (query.includes('SwitchboardSearchIssues')) {
        return new Response(JSON.stringify({ data: { issues: { nodes: [linearEng142Node()] } } }), {
          status: 200,
        });
      }
      if (query.includes('attachmentLinkURL')) {
        return new Response(
          JSON.stringify({ data: { attachmentLinkURL: { success: true, attachment: { id: 'att-1' } } } }),
          { status: 200 },
        );
      }
      if (query.includes('commentCreate')) {
        return new Response(
          JSON.stringify({ data: { commentCreate: { success: true, comment: { id: 'cmt-1' } } } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    };

    const prViewQueue: Array<Record<string, unknown>> = [];
    const ghCalls: Array<{ args: string[]; input?: string }> = [];
    const ghRunner: GhRunner = async (args, opts) => {
      ghCalls.push({ args, ...(opts?.input !== undefined ? { input: opts.input } : {}) });
      if (args[0] === '--version') {
        return { stdout: 'gh version 2.98.0\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'auth' && args[1] === 'status') {
        return { stdout: 'Logged in to github.com account Grey1ng\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'issue' && args[1] === 'list') {
        return {
          stdout: JSON.stringify([
            {
              id: 'gh-77',
              number: 77,
              title: 'GitHub 导入：终审自动提 PR',
              body: 'GitHub issue 列表正文：支持多源需求导入',
              state: 'OPEN',
              url: 'https://github.com/acme/demo/issues/77',
              labels: [{ name: 'feature' }],
              assignees: [{ login: 'Grey1ng' }],
              updatedAt: '2026-12-28T09:00:00Z',
            },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      if (args[0] === 'issue' && args[1] === 'view') {
        const num = Number(args[2]);
        return {
          stdout: JSON.stringify({
            id: `gh-${num}`,
            number: num,
            title: num === 77 ? 'GitHub 导入：终审自动提 PR' : `GitHub Issue #${num} 标题`,
            body: `GitHub issue #${num} 完整正文：支持多源需求导入`,
            state: 'OPEN',
            url: `https://github.com/acme/demo/issues/${num}`,
            labels: [{ name: 'feature' }],
            assignees: [{ login: 'Grey1ng' }],
            comments: [
              {
                author: { login: 'reviewer' },
                body: `Issue #${num} 补充评论：关注门禁结果`,
                createdAt: '2026-12-28T09:10:00Z',
              },
            ],
            updatedAt: '2026-12-28T09:20:00Z',
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      if (args[0] === 'pr' && args[1] === 'create') {
        return { stdout: 'https://github.com/acme/demo/pull/42\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'pr' && args[1] === 'edit') {
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        const payload = prViewQueue.shift() ?? openPrPayload('OPEN');
        return { stdout: JSON.stringify(payload), stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: `unexpected gh args: ${args.join(' ')}`, exitCode: 1 };
    };

    const githubAdapter = new GitHubCliAdapter({ ghRunner, ghPath: 'gh.exe' });
    const linearAdapter = new LinearGraphqlAdapter({ secretStore, fetchImpl });

    // ---------- 3. 静态文件服务器 + 真实 SwitchboardServer ----------
    const staticInfo = await startStaticServer(DIST_DIR);
    staticServer = staticInfo.server;
    const webOrigin = staticInfo.origin;

    const noop = async () => undefined;
    const outboxHandlers = {
      DISPATCH_WORKER: noop,
      RUN_VERIFICATION: noop,
      DISPATCH_REVIEWER: noop,
      MERGE_TO_INTEGRATION: noop,
      DISPATCH_CONFLICT_RESOLVER: noop,
      NOTIFY_RUN_READY_FOR_FINAL_REVIEW: noop,
      NOTIFY_ESCALATION: noop,
      NOTIFY_APPROVAL_DECISION: noop,
      DISPATCH_DIFF_COMMENTS: noop,
    };
    // TASK-018C 模拟安装器：真实走 /api/providers/install* 与浏览器轮询，绝不触发真实 npm 全局安装
    const elevenBuiltinIdsOrder = [
      'agy',
      'qoderclicn',
      'qodercli',
      'workbuddy',
      'doubao',
      'claude',
      'codex',
      'opencode',
      'gemini',
      'dsh',
      'trae',
    ];
    const e2eNpmPackages: Record<string, string[]> = {
      qoderclicn: ['@qodercn-ai/qoderclicn'],
      qodercli: ['@qoder-ai/qodercli'],
      workbuddy: ['@tencent-ai/codebuddy-code'],
      doubao: ['@bytedance/doubao-cli'],
      claude: ['@anthropic-ai/claude-code', '@zed-industries/claude-agent-acp'],
      codex: ['@openai/codex', '@agentclientprotocol/codex-acp'],
      opencode: ['@opencode/cli'],
      gemini: ['@google/gemini-cli'],
      dsh: ['@deepseek-ai/dsh'],
    };
    const e2eInstallSpecs: ProviderInstallSpec[] = [
      ...elevenBuiltinIdsOrder.map((id) => {
        if (id === 'agy' || id === 'trae') {
          return {
            providerId: id as CliProviderId,
            method: 'manual' as const,
            packages: [],
            commandPreview: '从官网下载官方安装器',
            downloadUrl: id === 'trae' ? 'https://www.trae.cn/' : 'https://antigravity.google/',
            note: '非 npm 独立分发，请前往官网下载安装。',
          };
        }
        const packages = e2eNpmPackages[id]!;
        return {
          providerId: id as CliProviderId,
          method: 'npm' as const,
          packages,
          ...(id === 'claude'
            ? { acpUpgradePackages: ['@zed-industries/claude-agent-acp'] }
            : id === 'codex'
              ? { acpUpgradePackages: ['@agentclientprotocol/codex-acp'] }
              : {}),
          commandPreview: `npm install -g ${packages.join(' ')}`,
          note: '官方 npm 白名单安装',
        };
      }),
    ];
    const e2eInstallJobs = new Map<string, ProviderInstallJob>();
    let e2eInstallSeq = 0;
    const e2eProviderInstaller = {
      getInstallSpecs: () => e2eInstallSpecs,
      startInstall: (providerId: CliProviderId, variant: ProviderInstallVariant = 'default') => {
        const spec = e2eInstallSpecs.find((s) => s.providerId === providerId);
        if (!spec || spec.method !== 'npm') {
          throw new Error(`${providerId} 不支持 npm 一键安装`);
        }
        const packages =
          variant === 'acp_only' ? (spec.acpUpgradePackages ?? spec.packages) : spec.packages;
        const job: ProviderInstallJob = {
          id: `e2e-install-${++e2eInstallSeq}`,
          providerId,
          variant,
          packages,
          commandPreview: `npm install -g ${packages.join(' ')}`,
          status: 'running',
          logs: '',
          startedAt: new Date().toISOString(),
        };
        e2eInstallJobs.set(job.id, job);
        return job;
      },
      getJob: (jobId: string) => {
        const job = e2eInstallJobs.get(jobId);
        if (job && job.status === 'running') {
          job.logs = [
            '$ npm install -g --no-audit --no-fund ' + job.packages.join(' '),
            'fetching package metadata from registry.npmjs.org…',
            `installing ${job.packages.map((p) => `${p}@latest`).join(' + ')}`,
            'rebuilding native dependencies… done',
          ].join('\n');
        }
        return job;
      },
      cancel: (jobId: string) => {
        const job = e2eInstallJobs.get(jobId);
        if (job && job.status === 'running') {
          job.status = 'cancelled';
          job.completedAt = new Date().toISOString();
          job.logs = `${job.logs}\n[Switchboard] 已取消安装并清理子进程树`;
        }
        return job;
      },
      dispose: async () => undefined,
    };

    const startSwitchboard = async (port: number): Promise<SwitchboardServerInstance> =>
      createSwitchboardServer({
        dbPath,
        port,
        token: SERVER_TOKEN,
        memoryRootDir,
        worktreeRoot,
        cacheDir,
        secretStore,
        githubAdapter,
        linearAdapter,
        enablePrPolling: false,
        enableLeaderboardAutoSync: false,
        extraAllowedOrigins: [webOrigin],
        providerProber: async () => providerHealthList(),
        providerInstaller: e2eProviderInstaller,
        outboxHandlers,
      });

    server = await startSwitchboard(0);
    const serverPort = server.port;

    const api = async (method: string, apiPath: string, body?: unknown) => {
      if (!server) throw new Error('server not ready');
      const res = await fetch(`${server.baseUrl}${apiPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${server.token}`,
          Origin: server.baseUrl,
          'Content-Type': 'application/json',
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return {
        status: res.status,
        text,
        json: (() => {
          try {
            return JSON.parse(text) as Record<string, unknown>;
          } catch {
            return {};
          }
        })(),
      };
    };
    const sendCommand = async (type: string, payload: Record<string, unknown>) => {
      const response = await api('POST', '/api/commands', { type, payload });
      expect(response.status, response.text).toBe(200);
      return response.json;
    };
    const getSnapshot = async () => {
      const response = await api('GET', '/api/snapshot');
      return response.json as {
        projects: Record<
          string,
          {
            id: string;
            name: string;
            repoPath: string;
            githubRepo?: string;
            linearTeamId?: string;
            autoWritebackLinear?: boolean;
            strategyId?: string;
            verifyCommands?: string[];
            coordinatorProvider?: string;
          }
        >;
        strategies?: Record<
          string,
          {
            id: string;
            name: string;
            isDefault: boolean;
            coordinatorProvider: string;
            coordinatorModel?: string;
            coordinatorEffort?: string;
            availableProviders: string[];
          }
        >;
        runs: Record<
          string,
          {
            id: string;
            projectId: string;
            title: string;
            status: string;
            baseBranch: string;
            integrationBranch?: string;
            prNumber?: number;
            prUrl?: string;
            prStatus?: string;
            coordinatorModel?: string;
            coordinatorEffort?: string;
            sourceIssueRef?: { identifier: string };
          }
        >;
        tasks: Record<
          string,
          { id: string; runId: string; title: string; status: string; sourceIssueRef?: { identifier: string } }
        >;
      };
    };

    await sendCommand('project.create', {
      id: PROJECT_ID,
      name: PROJECT_NAME,
      repoPath: repoDir,
      defaultBaseBranch: 'main',
      verifyCommands: [],
      availableProviders: ['agy'],
      roleBindings: {},
      syncMemoryToRepo: false,
      permissionMode: 'GRADED',
      commandWhitelist: [],
      maxReviewRejects: 2,
      maxConsecutiveErrors: 3,
      maxProcessCrashes: 2,
      silentTimeoutMinutes: 10,
      maxClarificationRounds: 3,
    });

    // ---------- 4. 启动真浏览器 ----------
    browser = await chromium.launch({ executablePath, headless: true });
    context = await browser.newContext({
      viewport: { width: 1600, height: 1000 },
      colorScheme: 'dark',
      locale: 'zh-CN',
    });
    page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const consoleErrors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });

    // 离线拟真模型目录：拦截 catalog HTTP 接口，绝不触发真实 CLI 探测、宿主网络或宿主缓存
    const e2eCatalogPayload = {
      ok: true,
      providers: [
        {
          providerId: 'agy',
          available: true,
          executablePath: 'C:/offline-e2e/agy.exe',
          version: '1.6.4',
          acpSupported: true,
          probeSource: 'acp',
          runtimeKind: 'acp-cli',
          supportsCoordinator: true,
          defaultModel: 'gemini-4-neon',
          defaultEffort: 'high',
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          models: [
            {
              id: 'gemini-4-neon',
              name: 'Gemini Neon',
              locked: false,
              recommendedDefaultAllowed: true,
              aihotRank: 6,
              aihotScore: 75.3,
            },
            {
              id: 'gemini-4-carbon',
              name: 'Gemini Carbon',
              locked: false,
              recommendedDefaultAllowed: true,
              aihotRank: 7,
              aihotScore: 75,
            },
            {
              id: 'gemini-4-helium',
              name: 'Gemini Helium',
              locked: false,
              recommendedDefaultAllowed: true,
              aihotRank: 10,
              aihotScore: 73.4,
            },
            {
              id: 'gemini-4-hydrogen',
              name: 'Gemini Hydrogen',
              locked: false,
              recommendedDefaultAllowed: true,
              aihotRank: 16,
              aihotScore: 71.3,
            },
            {
              id: 'claude-opus-5-5',
              name: 'Claude Opus 5.5',
              locked: false,
              recommendedDefaultAllowed: false,
              aihotRank: 5,
              aihotScore: 76.5,
            },
            {
              id: 'gemini-locked',
              name: 'Gemini Locked',
              locked: true,
              recommendedDefaultAllowed: false,
            },
          ],
          probedAt: new Date().toISOString(),
        },
        {
          providerId: 'qoderclicn',
          available: true,
          executablePath: 'C:/offline-e2e/qoderclicn.exe',
          version: '1.2.0',
          acpSupported: true,
          probeSource: 'acp',
          runtimeKind: 'acp-cli',
          supportsCoordinator: true,
          defaultModel: 'kmodel',
          defaultEffort: 'xhigh',
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          models: [
            {
              id: 'auto',
              name: 'Qoder Auto',
              locked: false,
              recommendedDefaultAllowed: true,
              creditMultiplier: 0.5,
              aihotRank: 4,
              aihotScore: 77.1,
            },
            {
              id: 'kmodel',
              name: 'Kimi K3.2',
              locked: false,
              recommendedDefaultAllowed: true,
              creditMultiplier: 1,
              aihotRank: 3,
              aihotScore: 78.4,
            },
            {
              id: 'qmodel_latest',
              name: 'Qoder Latest',
              locked: false,
              recommendedDefaultAllowed: true,
              creditMultiplier: 1.2,
              aihotRank: 9,
              aihotScore: 74.2,
            },
          ],
          probedAt: new Date().toISOString(),
        },
        {
          providerId: 'workbuddy',
          available: true,
          executablePath: 'C:/offline-e2e/workbuddy.exe',
          version: '2.0.1',
          acpSupported: true,
          probeSource: 'acp',
          runtimeKind: 'acp-cli',
          supportsCoordinator: true,
          defaultModel: 'wb-pro',
          defaultEffort: 'high',
          supportedEfforts: ['low', 'medium', 'high'],
          models: [
            {
              id: 'wb-pro',
              name: 'WorkBuddy Pro',
              locked: false,
              recommendedDefaultAllowed: true,
              creditMultiplier: 1,
              aihotRank: 8,
              aihotScore: 74.8,
            },
            {
              id: 'wb-flash',
              name: 'WorkBuddy Flash',
              locked: false,
              recommendedDefaultAllowed: true,
              creditMultiplier: 0.4,
              aihotRank: 14,
              aihotScore: 72.1,
            },
          ],
          probedAt: new Date().toISOString(),
        },
      ],
      leaderboard: {
        source: 'e2e-offline-fixture',
        fetchedAt: new Date().toISOString(),
        stale: false,
        entryCount: 0,
      },
    };
    const catalogCorsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    };
    await page.route('**/api/providers/catalog*', async (route) => {
      if (route.request().method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers: catalogCorsHeaders, body: '' });
        return;
      }
      await route.fulfill({
        status: 200,
        headers: { ...catalogCorsHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(e2eCatalogPayload),
      });
    });

    const appUrl = `${webOrigin}/?serverUrl=${encodeURIComponent(server.baseUrl)}&token=${encodeURIComponent(server.token)}`;
    await page.goto(appUrl, { waitUntil: 'domcontentloaded' });

    // 等待 WS 连接并拉取中文项目（极简左栏展示项目名）
    await page.waitForFunction(
      () => {
        const project = document.querySelector('[data-testid="fleet-project-p-cn"]');
        return Boolean(project && (project.textContent ?? '').includes('中文项目_协作平台'));
      },
      undefined,
      { timeout: 20_000 },
    );
    const connectionStatus = async () =>
      await page!.evaluate(
        () =>
          document.querySelector('[data-testid="scope-connection"]')?.getAttribute('data-status') ??
          '',
      );
    await waitFor(
      async () => (await connectionStatus()) === 'connected',
      15_000,
      '浏览器 WS 连接成功',
    );

    // ---------- 步骤 1：中文路径项目 + 亮暗双主题切换 + 极简顶栏正常态 ----------
    const projectSnapshot = (await getSnapshot()).projects[PROJECT_ID]!;
    expect(projectSnapshot.name).toBe(PROJECT_NAME);
    expect(projectSnapshot.repoPath).toContain('中文项目_协作平台');
    const bodyTextInitial = await page.evaluate(() => document.body.innerText);
    expect(bodyTextInitial).toContain(PROJECT_NAME);
    expect(bodyTextInitial).not.toContain(projectSnapshot.repoPath);

    // 正常态不出现「待审批 0 / 熔断 0 / 检查点 0」等零值噪音，也不再有旧的下拉/视图切换件
    const headerTextNormal = await page.locator('header').innerText();
    expect(headerTextNormal).not.toMatch(/待审批\s*0|熔断\s*0|检查点\s*0/);
    expect(
      await page
        .locator(
          '[data-testid="scope-approvals-badge"], [data-testid="scope-escalated-badge"], [data-testid="scope-final-review-button"], [data-testid="scope-pr-badge"]',
        )
        .count(),
    ).toBe(0);
    expect(
      await page
        .locator(
          '[data-testid="scope-project-select"], [data-testid="scope-run-select"], [data-testid="scope-view-toggle"]',
        )
        .count(),
    ).toBe(0);

    // Alma 通顶一体壳：左栏承载品牌/连接/项目/底部操作栏；右侧主舞台顶部仅极细无框面包屑行
    await page.getByTestId('fleet-tree').waitFor({ state: 'visible' });
    await page.getByTestId('scope-brand').waitFor({ state: 'visible' });
    await page.getByTestId('sidebar-collapse-button').waitFor({ state: 'visible' });
    await page.getByTestId('sidebar-new-run').waitFor({ state: 'visible' });
    await page.getByTestId('floating-tool-rail').waitFor({ state: 'visible' });
    expect(await page.getByText('尚未选择对话').isVisible()).toBe(true);
    expect(await page.getByTestId('sidebar-project-tree').isVisible()).toBe(true);
    expect(await page.getByTestId('fleet-project-p-cn').isVisible()).toBe(true);
    expect((await page.getByTestId('fleet-project-p-cn').textContent()) ?? '').toContain(PROJECT_NAME);
    expect(await page.getByText('暂无对话，点击 + 新建').isVisible()).toBe(true);
    const headerBox = await page.locator('header').boundingBox();
    expect(headerBox?.height ?? 999).toBeLessThanOrEqual(48);
    const railButtons = await page
      .locator(
        '[data-testid="rail-progress-button"], [data-testid="rail-diff-button"], [data-testid="rail-terminal-button"], [data-testid="rail-checkpoints-button"]',
      )
      .count();
    expect(railButtons).toBe(4);

    await page.getByTestId('theme-light').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    expect(await page.evaluate(() => document.documentElement.classList.contains('light'))).toBe(true);

    await page.getByTestId('theme-dark').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true);

    // ---------- 步骤 2：设置页外部集成（DPAPI 零明文） ----------
    await page.getByTestId('scope-view-settings').click();
    await page.getByTestId('scope-page-title').waitFor({ state: 'visible' });
    expect(await page.getByTestId('scope-page-title').textContent()).toBe('引擎与模型');
    await page.getByTestId('scope-back-to-workbench').waitFor({ state: 'visible' });
    // 瘦身后首屏只有「本机已安装引擎与模型 + AIHOT 排行榜」，高级配置默认收起
    await page.getByTestId('provider-card-agy').waitFor({ state: 'visible' });
    await page.getByTestId('leaderboard-section').waitFor({ state: 'visible' });
    expect(await page.getByTestId('settings-integrations-section').count()).toBe(0);
    expect(await page.getByTestId('settings-reconnect').count()).toBe(0);
    const advancedToggle = page.getByTestId('settings-advanced-toggle');
    expect(await advancedToggle.getAttribute('aria-expanded')).toBe('false');
    await advancedToggle.click();
    expect(await advancedToggle.getAttribute('aria-expanded')).toBe('true');
    await page.getByTestId('settings-integrations-section').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="settings-github-card"]');
      return Boolean(card && (card.textContent ?? '').includes('已登录') && (card.textContent ?? '').includes('Grey1ng'));
    });
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="settings-linear-card"]');
      return Boolean(card && (card.textContent ?? '').includes('未配置'));
    });

    const keyInput = page.getByTestId('linear-api-key-input');
    expect(await keyInput.getAttribute('type')).toBe('password');
    await keyInput.fill(LINEAR_KEY);
    expect(await keyInput.inputValue()).toBe(LINEAR_KEY);
    await page.getByTestId('linear-save-button').click();
    await page.waitForFunction(() => {
      const input = document.querySelector('[data-testid="linear-api-key-input"]') as HTMLInputElement | null;
      return Boolean(input && input.value === '');
    });
    await page.waitForFunction(() => {
      const card = document.querySelector('[data-testid="settings-linear-card"]');
      return Boolean(
        card &&
          (card.textContent ?? '').includes('已加密配置') &&
          (card.textContent ?? '').includes('lin_...3210') &&
          (card.textContent ?? '').includes('Windows DPAPI'),
      );
    });
    const bodyAfterLinearSave = await page.evaluate(() => document.body.innerText);
    expect(bodyAfterLinearSave).not.toContain(LINEAR_KEY);
    expect(bodyAfterLinearSave).toContain('lin_...3210');

    // 真实磁盘 / HTTP 响应零明文校验
    const secretRaw = await fs.readFile(secretFile, 'utf8');
    expect(secretRaw).not.toContain(LINEAR_KEY);
    const statusRes = await api('GET', '/api/integrations/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.text).not.toContain(LINEAR_KEY);
    expect((statusRes.json.status as { linear: { configured: boolean; maskedKeyHint: string } }).linear).toMatchObject({
      configured: true,
      maskedKeyHint: 'lin_...3210',
    });

    await page.getByTestId('linear-test-button').click();
    await page.waitForFunction(() => {
      const message = document.querySelector('[data-testid="linear-message"]');
      return Boolean(message && (message.textContent ?? '').includes('可见团队 1 个'));
    });

    // 项目集成绑定（githubRepo / linearTeamId / autoWritebackLinear）
    await page.getByTestId('project-github-repo-input').fill('acme/demo');
    await page.getByTestId('project-linear-team-select').waitFor({ state: 'visible' });
    await page.getByTestId('project-linear-team-select').click();
    await page.getByTestId('project-linear-team-select-option-t-eng').click();
    expect(await page.getByTestId('project-linear-team-select').getAttribute('data-value')).toBe('t-eng');
    expect(await page.getByTestId('project-linear-team-input').inputValue()).toBe('t-eng');
    const writebackToggle = page.getByTestId('project-auto-writeback-toggle');
    expect(await writebackToggle.getAttribute('aria-checked')).toBe('false');
    await writebackToggle.click();
    expect(await writebackToggle.getAttribute('aria-checked')).toBe('true');
    await page.getByTestId('project-integrations-save').click();
    await waitFor(
      async () => {
        const project = (await getSnapshot()).projects[PROJECT_ID];
        return (
          project?.githubRepo === 'acme/demo' &&
          project?.linearTeamId === 't-eng' &&
          project?.autoWritebackLinear === true
        );
      },
      10_000,
      '项目集成绑定保存到服务端快照',
    );

    // ---------- 步骤 3：通过「···」更多菜单进入共享记忆，验证 GFM 渲染 ----------
    await page.getByTestId('scope-more-menu-button').click();
    await page.getByTestId('scope-more-menu').waitFor({ state: 'visible' });
    const moreMenuText = await page.getByTestId('scope-more-menu').innerText();
    expect(moreMenuText).toContain('可回退节点');
    expect(moreMenuText).toContain('共享记忆');
    expect(moreMenuText).toContain('依赖看板');
    expect(moreMenuText).toContain('Issue & PR');
    expect(moreMenuText).toContain('本地服务连接设置');
    await page.getByTestId('scope-view-memory').click();
    await page.getByTestId('memory-new-button').click();
    await page.getByTestId('memory-create-slug').fill('gfm-checklist');
    await page.getByTestId('memory-create-topic').fill('GFM 回归检查清单');
    const gfmContent = [
      '# 发布检查清单',
      '',
      '| 阶段 | 状态 | 负责人 |',
      '| --- | --- | --- |',
      '| CP-4 前端收尾 | 进行中 | TRAE |',
      '| 终审 PR | 待办 | Qoder |',
      '',
      '- [x] 已完成接口对齐',
      '- [ ] 待完成亮暗截图',
    ].join('\n');
    await page.getByTestId('memory-create-content').fill(gfmContent);
    await page.getByTestId('memory-create-submit').click();
    await page.getByTestId('memory-item-gfm-checklist').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const preview = document.querySelector('[data-testid="memory-preview"]');
      return Boolean(preview && preview.querySelector('table') && preview.querySelectorAll('input[type="checkbox"]').length === 2);
    });
    const memoryPreview = await page.evaluate(() => {
      const preview = document.querySelector('[data-testid="memory-preview"]')!;
      const table = preview.querySelector('table');
      const checkboxes = Array.from(preview.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
      return {
        tableText: table?.textContent ?? '',
        checkboxCount: checkboxes.length,
        checked: checkboxes.map((box) => box.checked),
        disabled: checkboxes.map((box) => box.disabled),
        hasChatMarkdown: Boolean(preview.querySelector('[data-testid="chat-markdown"]')),
      };
    });
    expect(memoryPreview.hasChatMarkdown).toBe(true);
    expect(memoryPreview.tableText).toContain('CP-4 前端收尾');
    expect(memoryPreview.tableText).toContain('Qoder');
    expect(memoryPreview.checkboxCount).toBe(2);
    expect(memoryPreview.checked).toEqual([true, false]);
    expect(memoryPreview.disabled).toEqual([true, true]);

    // ---------- 步骤 4：通过「···」更多菜单进入 Issue & PR 全流程 ----------
    await page.getByTestId('scope-more-menu-button').click();
    await page.getByTestId('scope-view-issues').click();
    await page.getByTestId('issue-browser-panel').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const overview = document.querySelector('[data-testid="integration-overview-bar"]');
      const text = overview?.textContent ?? '';
      return text.includes('acme/demo') && text.includes('t-eng') && text.includes('lin_...3210');
    });
    await page.getByTestId('issue-card-#77').waitFor({ state: 'visible' });
    expect(await page.getByTestId('issue-card-#77').textContent()).toContain('GitHub 导入：终审自动提 PR');

    await page.getByTestId('issue-import-new-run-#77').click();
    let run1:
      | {
          id: string;
          title: string;
          status: string;
          baseBranch: string;
          integrationBranch?: string;
        }
      | undefined;
    await waitFor(
      async () => {
        const snapshot = await getSnapshot();
        run1 = Object.values(snapshot.runs).find((run) => run.sourceIssueRef?.identifier === '#77');
        return Boolean(run1?.integrationBranch);
      },
      10_000,
      '浏览器点击「新建独立 Run」后服务端创建 Run',
    );
    expect(run1).toBeTruthy();
    const runId = run1!.id;
    const integrationBranch = run1!.integrationBranch!;
    await runGit(['branch', integrationBranch, 'main'], { cwd: repoDir });

    // 等待界面自动切中新建 Run
    await page.waitForFunction((title) => {
      const panel = document.querySelector('[data-testid="pr-delivery-panel"]');
      return Boolean(panel && (panel.textContent ?? '').includes(title));
    }, run1!.title);

    // 切到 Linear 查 ENG-142 并追加至当前 Run
    await page.getByTestId('issue-source-linear').click();
    await page.getByTestId('issue-search-input').fill('ENG-142');
    await page.getByTestId('issue-search-button').click();
    await page.getByTestId('issue-card-ENG-142').waitFor({ state: 'visible' });
    expect(await page.getByTestId('issue-card-ENG-142').textContent()).toContain('子问题');
    await page.getByTestId('issue-import-add-task-ENG-142').click();
    let task1: { id: string; runId: string } | undefined;
    await waitFor(
      async () => {
        const snapshot = await getSnapshot();
        task1 = Object.values(snapshot.tasks).find(
          (task) => task.runId === runId && task.sourceIssueRef?.identifier === 'ENG-142',
        );
        return Boolean(task1);
      },
      10_000,
      '浏览器点击「追加至当前 Run」后服务端创建任务卡',
    );
    expect(task1).toBeTruthy();

    // 服务端将 Run 推到 READY_FOR_FINAL_REVIEW（真实 git worktree + 合并集成）
    await sendCommand('plan.approve', { runId });
    const driveTaskToMerging = async (
      taskId: string,
      branchName: string,
      wtPath: string,
      fileRel: string,
      fileContent: string,
      startPoint: string,
    ) => {
      await runGit(['worktree', 'add', '-b', branchName, wtPath, startPoint], { cwd: repoDir });
      await fs.mkdir(path.dirname(path.join(wtPath, fileRel)), { recursive: true });
      await fs.writeFile(path.join(wtPath, fileRel), fileContent, 'utf8');
      await runGit(['add', fileRel], { cwd: wtPath });
      await runGit(['commit', '-m', `feat: update ${fileRel}`], { cwd: wtPath });
      await sendCommand('task.dispatch', { taskId, sessionId: `sess-${taskId}`, worktreePath: wtPath, branchName });
      await sendCommand('task.markRunning', { taskId });
      await sendCommand('task.submitHandoff', { taskId, handoffPath: `handoffs/${taskId}.md`, summary: '已实现并自测' });
      await sendCommand('task.verificationCompleted', { taskId, passed: true, exitCode: 0, summary: 'vitest passed' });
      await sendCommand('task.reviewVerdict', { taskId, verdict: 'PASS', summary: '总控验收通过', comments: [] });
    };
    const mergeTaskBranchIntoIntegration = async (intBranch: string, taskBranch: string, tag: string) => {
      const tmpIntWt = path.join(baseDir, `int-wt-${tag}`);
      await runGit(['worktree', 'add', tmpIntWt, intBranch], { cwd: repoDir });
      await runGit(
        ['-c', 'user.name=Switchboard', '-c', 'user.email=sb@local', 'merge', '--no-ff', '-m', `merge ${taskBranch}`, taskBranch],
        { cwd: tmpIntWt },
      );
      await runGit(['worktree', 'remove', '--force', tmpIntWt], { cwd: repoDir });
    };
    const taskBranch = `task/${task1!.id}-a`;
    const taskWt = path.join(worktreeRoot, 'run1', 't1');
    await driveTaskToMerging(
      task1!.id,
      taskBranch,
      taskWt,
      'src/linear-task.txt',
      'linear task implemented\n',
      integrationBranch,
    );
    await mergeTaskBranchIntoIntegration(integrationBranch, taskBranch, 't1');
    await sendCommand('task.mergeCompleted', { taskId: task1!.id, outcome: 'INTEGRATED', conflictFiles: [] });
    await waitFor(
      async () => (await getSnapshot()).runs[runId]?.status === 'READY_FOR_FINAL_REVIEW',
      10_000,
      'Run 进入 READY_FOR_FINAL_REVIEW',
    );

    // 浏览器侧等待事件驱动提醒「待验收合并」，点击回到主工作台并定位检查点验收卡片
    await page.getByTestId('scope-final-review-button').waitFor({ state: 'visible' });
    await page.getByTestId('scope-final-review-button').click();
    await page.getByTestId('simple-workbench').waitFor({ state: 'visible' });
    const checkpointCard = page.getByTestId('checkpoint-review-card');
    await checkpointCard.waitFor({ state: 'visible' });
    const checkpointText = await checkpointCard.innerText();
    expect(checkpointText).toContain('本轮任务已全部通过验证与总控验收');
    expect(checkpointText).toContain('项完成');
    expect(checkpointText).toContain(
      '如需调整任何细节，直接在下方输入框告诉总控即可，总控会自动派工修改。',
    );
    expect(await page.getByTestId('checkpoint-view-diff-button').isVisible()).toBe(true);
    expect(await page.getByTestId('checkpoint-open-pr-button').isVisible()).toBe(true);

    // 合并到主分支：先展开内联确认区查看合并策略，再取消（不改变状态，继续 PR 流程）
    await page.getByTestId('checkpoint-merge-local-button').click();
    await page.getByTestId('checkpoint-merge-confirm').waitFor({ state: 'visible' });
    expect(await page.getByTestId('checkpoint-merge-strategy').getAttribute('data-value')).toBe('merge');
    await page.getByTestId('checkpoint-merge-strategy').click();
    await page.locator('[data-slot="select-content"]').waitFor({ state: 'visible' });
    const mergeOptionsText = await page.locator('[data-slot="select-content"]').innerText();
    expect(mergeOptionsText).toContain('合并提交 (--no-ff)');
    expect(mergeOptionsText).toContain('压缩合并 (Squash)');
    await page.keyboard.press('Escape');
    await page.locator('[data-slot="select-content"]').waitFor({ state: 'detached' });
    expect(await page.getByTestId('checkpoint-merge-confirm').count()).toBe(1);
    await page.getByTestId('checkpoint-merge-cancel-button').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="checkpoint-merge-confirm"]'));

    // 查看代码改动：打开右栏并切到「代码改动」标签
    await page.getByTestId('checkpoint-view-diff-button').click();
    await page.getByTestId('progress-detail-tabs').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const diffTab = document.querySelector('[data-testid="progress-tab-diff"]');
      const diffPanel = document.querySelector('[data-testid="diff-panel"]');
      return Boolean(
        diffTab &&
          diffTab.getAttribute('data-state') === 'on' &&
          diffPanel,
      );
    });
    await page.getByTestId('progress-back-to-list').click();
    await page.getByTestId('progress-task-list').waitFor({ state: 'visible' });

    // 右栏可折叠：收起后隐藏、再次展开恢复
    await page.getByTestId('toggle-progress-drawer').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="dispatch-progress-panel"]'));
    await page.getByTestId('toggle-progress-drawer').click();
    await page.getByTestId('dispatch-progress-panel').waitFor({ state: 'visible' });

    // 检查点验收卡片「提 GitHub PR / 查看 PR」跳转 Issue & PR
    await page.getByTestId('checkpoint-open-pr-button').click();
    await page.getByTestId('issue-browser-panel').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-testid="pr-submit-button"]') as HTMLButtonElement | null;
      return Boolean(button && !button.disabled && (button.textContent ?? '').includes('推送并创建 PR'));
    });

    prViewQueue.push(openPrPayload('CHECKS_PENDING'));
    await page.getByTestId('pr-submit-button').click();
    await page.getByTestId('pr-status-section').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const badge = document.querySelector('[data-testid="pr-status-badge"]');
      const checks = document.querySelector('[data-testid="pr-checks-list"]');
      const scopeBadge = document.querySelector('[data-testid="scope-pr-badge"]');
      const submit = document.querySelector('[data-testid="pr-submit-button"]');
      return Boolean(
        badge &&
          (badge.textContent ?? '').includes('CI 进行中') &&
          checks &&
          (checks.textContent ?? '').includes('ci/build') &&
          scopeBadge &&
          (scopeBadge.textContent ?? '').includes('PR #42') &&
          (scopeBadge.textContent ?? '').includes('CI 进行中') &&
          submit &&
          (submit.textContent ?? '').includes('推送并更新 PR'),
      );
    });
    const openedSnapshot = await getSnapshot();
    expect(openedSnapshot.runs[runId]?.status).toBe('PR_OPEN');
    expect(openedSnapshot.runs[runId]?.prNumber).toBe(42);

    prViewQueue.push(openPrPayload('CHECKS_PASSING'));
    await page.getByTestId('pr-refresh-status-button').click();
    await page.waitForFunction(() => {
      const badge = document.querySelector('[data-testid="pr-status-badge"]');
      const checks = document.querySelector('[data-testid="pr-checks-list"]');
      const scopeBadge = document.querySelector('[data-testid="scope-pr-badge"]');
      return Boolean(
        badge &&
          (badge.textContent ?? '').includes('CI 通过') &&
          checks &&
          (checks.textContent ?? '').includes('ci/e2e') &&
          scopeBadge &&
          (scopeBadge.textContent ?? '').includes('CI 通过'),
      );
    });
    expect((await getSnapshot()).runs[runId]?.prStatus).toBe('CHECKS_PASSING');

    // ---------- 步骤 5：真实断线重连与游标增量补拉回归 ----------
    await page.evaluate(() => {
      (window as unknown as { __sbAliveMarker?: string }).__sbAliveMarker = 'alive-without-reload';
    });
    await server.close();
    server = null;
    await page.waitForFunction(
      () => {
        const connection = document.querySelector('[data-testid="scope-connection"]');
        const status = connection?.getAttribute('data-status') ?? '';
        const text = connection?.textContent ?? '';
        return (
          status === 'reconnecting' ||
          status === 'disconnected' ||
          status === 'stopped' ||
          text.includes('正在重连') ||
          text.includes('未连接')
        );
      },
      undefined,
      { timeout: 10_000 },
    );
    server = await startSwitchboard(serverPort);
    // event-sink 修复后：服务端重启无需任何重保存 workaround，项目集成绑定必须原样持久保留
    const persistedAfterRestart = await getSnapshot();
    expect(persistedAfterRestart.projects[PROJECT_ID]?.githubRepo).toBe('acme/demo');
    expect(persistedAfterRestart.projects[PROJECT_ID]?.linearTeamId).toBe('t-eng');
    expect(persistedAfterRestart.projects[PROJECT_ID]?.autoWritebackLinear).toBe(true);
    // 断线窗口内写入新事件：新建一个可识别的 Run
    await sendCommand('run.create', {
      projectId: PROJECT_ID,
      title: '断线补拉验证 Run',
      goal: '验证 WS 断线重连后游标增量补拉',
      mode: 'single',
    });
    await page.waitForFunction(
      () => {
        const connection = document.querySelector('[data-testid="scope-connection"]');
        return connection?.getAttribute('data-status') === 'connected';
      },
      undefined,
      { timeout: 20_000 },
    );
    await page.waitForFunction(
      () => {
        const tree = document.querySelector('[data-testid="fleet-tree"]');
        return Boolean(tree && (tree.textContent ?? '').includes('断线补拉验证 Run'));
      },
      undefined,
      { timeout: 20_000 },
    );
    expect(
      await page.evaluate(() => (window as unknown as { __sbAliveMarker?: string }).__sbAliveMarker),
    ).toBe('alive-without-reload');
    expect(pageErrors).toEqual([]);

    // ---------- 步骤 6：重启持久化 UI 校验 + 基准漂移 + 1280/1600 零重叠/零横向溢出断言 ----------
    await fs.writeFile(path.join(repoDir, 'docs-main-1.txt'), 'main 新提交 1\n', 'utf8');
    await runGit(['add', 'docs-main-1.txt'], { cwd: repoDir });
    await runGit(['commit', '-m', 'chore: main 新提交 1'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'docs-main-2.txt'), 'main 新提交 2\n', 'utf8');
    await runGit(['add', 'docs-main-2.txt'], { cwd: repoDir });
    await runGit(['commit', '-m', 'chore: main 新提交 2'], { cwd: repoDir });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => {
        const connection = document.querySelector('[data-testid="scope-connection"]');
        const tree = document.querySelector('[data-testid="fleet-tree"]');
        return Boolean(
          connection &&
            connection.getAttribute('data-status') === 'connected' &&
            tree,
        );
      },
      undefined,
      { timeout: 20_000 },
    );

    // 重启+刷新后从「引擎与模型」高级配置验证项目绑定仍持久保留，且页面无明文密钥
    await page.getByTestId('scope-view-settings').click();
    await page.getByTestId('settings-advanced-toggle').click();
    await page.waitForFunction(
      () => {
        const repoInput = document.querySelector('[data-testid="project-github-repo-input"]') as HTMLInputElement | null;
        const teamInput = document.querySelector('[data-testid="project-linear-team-input"]') as HTMLInputElement | null;
        const toggle = document.querySelector('[data-testid="project-auto-writeback-toggle"]');
        return Boolean(
          repoInput &&
            repoInput.value === 'acme/demo' &&
            teamInput &&
            teamInput.value === 't-eng' &&
            toggle &&
            toggle.getAttribute('aria-checked') === 'true',
        );
      },
      undefined,
      { timeout: 15_000 },
    );
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(LINEAR_KEY);
    await page.getByTestId('scope-back-to-workbench').click();
    await page.getByTestId('simple-workbench').waitFor({ state: 'visible' });

    // 左栏点击对话切回 runId
    const runRow = page.getByTestId(`fleet-run-${runId}`);
    await runRow.waitFor({ state: 'visible' });
    await runRow.click();
    await page.getByTestId('coordinator-input').waitFor({ state: 'visible' });
    await page.getByTestId('coordinator-send').waitFor({ state: 'visible' });

    // 打开「···」更多菜单：漂移同步项（落后 2 提交）+ 琥珀圆点 + PR & CI 胶囊
    await page.getByTestId('scope-more-menu-button').click();
    await page.waitForFunction(
      () => {
        const sync = document.querySelector('[data-testid="scope-sync-base-button"]');
        const dot = document.querySelector('[data-testid="scope-more-drift-dot"]');
        const scopeBadge = document.querySelector('[data-testid="scope-pr-badge"]');
        return Boolean(
          sync &&
            (sync.textContent ?? '').includes('同步主分支最新代码（落后 2 提交）') &&
            dot &&
            scopeBadge &&
            (scopeBadge.textContent ?? '').includes('PR #42') &&
            (scopeBadge.textContent ?? '').includes('CI 通过'),
        );
      },
      undefined,
      { timeout: 15_000 },
    );
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('[data-testid="scope-more-menu"]'));

    // 侧栏一键折叠 / 展开
    await page.getByTestId('sidebar-collapse-button').click();
    await page.waitForFunction(
      () =>
        !document.querySelector('[data-testid="fleet-tree"]') &&
        Boolean(document.querySelector('[data-testid="sidebar-expand-button"]')),
    );
    await page.getByTestId('sidebar-expand-button').click();
    await page.getByTestId('fleet-tree').waitFor({ state: 'visible' });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(300);
    const metrics1280 = await measureAlmaLayout(page);
    expect(metrics1280.docScrollWidth).toBe(metrics1280.docClientWidth);
    expect(metrics1280.headerScrollWidth).toBe(metrics1280.headerClientWidth);
    expect(metrics1280.headerHeight).toBeLessThanOrEqual(48);
    expect(metrics1280.sidebarWidth).toBe(260);
    expect(metrics1280.overlapLeftRight).toBe(false);
    expect(metrics1280.overlapSettingsMore).toBe(false);
    expect(metrics1280.moreRight).toBeLessThan(metrics1280.settingsLeft);
    expect(metrics1280.leftRight).toBeLessThanOrEqual(metrics1280.rightLeft);
    expect(metrics1280.moreRight).toBeLessThanOrEqual(metrics1280.viewportWidth);
    expect(metrics1280.headerRight).toBeLessThanOrEqual(metrics1280.viewportWidth);
    expect(metrics1280.railInsideViewport).toBe(true);

    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.waitForTimeout(300);
    const metrics1600 = await measureAlmaLayout(page);
    expect(metrics1600.docScrollWidth).toBe(metrics1600.docClientWidth);
    expect(metrics1600.headerScrollWidth).toBe(metrics1600.headerClientWidth);
    expect(metrics1600.headerHeight).toBeLessThanOrEqual(48);
    expect(metrics1600.sidebarWidth).toBe(260);
    expect(metrics1600.overlapLeftRight).toBe(false);
    expect(metrics1600.overlapSettingsMore).toBe(false);
    expect(metrics1600.moreRight).toBeLessThan(metrics1600.settingsLeft);
    expect(metrics1600.leftRight).toBeLessThanOrEqual(metrics1600.rightLeft);
    expect(metrics1600.moreRight).toBeLessThanOrEqual(metrics1600.viewportWidth);
    expect(metrics1600.headerRight).toBeLessThanOrEqual(metrics1600.viewportWidth);
    expect(metrics1600.railInsideViewport).toBe(true);
    const headerTextFinal = await page.locator('header').innerText();
    expect(headerTextFinal).not.toMatch(/待审批\s*0|熔断\s*0|检查点\s*0/);
    expect(await page.getByTestId('scope-pr-badge').textContent()).toContain('PR #42');
    expect(await page.getByTestId('scope-pr-badge').textContent()).toContain('CI 通过');

    // ---------- 步骤 7：4 张 1600×1000 Alma 风格亮暗双主题真实截图 ----------
    await fs.mkdir(ASSETS_DIR, { recursive: true });
    const workbenchDark = path.join(ASSETS_DIR, 'task-009-alma-workbench-dark.png');
    const workbenchLight = path.join(ASSETS_DIR, 'task-009-alma-workbench-light.png');
    const drawerDark = path.join(ASSETS_DIR, 'task-009-alma-drawer-and-approval-dark.png');
    const drawerLight = path.join(ASSETS_DIR, 'task-009-alma-drawer-and-approval-light.png');

    // 为「进行中」对话写入一条真实总控对话轮次（含执行轨迹与用量），用于主工作台截图
    const activeRun = Object.values((await getSnapshot()).runs).find(
      (item) => item.title === '断线补拉验证 Run',
    );
    expect(activeRun).toBeTruthy();
    const activeRunId = activeRun!.id;
    await sendCommand('coordinator.startTurn', {
      runId: activeRunId,
      turnId: 'turn-alma-demo-1',
      userPrompt: '帮我梳理这轮 Alma 极简 UI 重构的验收要点，并确认代码风格与测试覆盖。',
      providerId: 'agy',
      model: 'gemini-4-neon',
      effort: 'high',
    });
    await sendCommand('coordinator.finishTurn', {
      runId: activeRunId,
      turnId: 'turn-alma-demo-1',
      status: 'COMPLETED',
      assistantText: [
        '已梳理本轮重构的验收要点：',
        '',
        '1. **通顶一体壳**：左侧栏承载品牌、连接状态与项目筛选，右侧主舞台只保留极细面包屑行。',
        '2. **无框排版对话流**：人类消息为右对齐柔和灰胶囊，总控回复直接以正文排版呈现。',
        '3. **悬浮一体 Composer**：模型、思考强度、用量与发送按钮全部收纳进同一个大圆角容器。',
        '4. **右缘悬浮工具竖条**：派单进度、代码改动、终端与可回退节点按需展开右侧抽屉。',
        '',
        '> 全功能零退化：审批、检查点验收、PR 与断线重连均已纳入端到端回归。',
      ].join('\n'),
      traceItems: [
        {
          id: 'trace-think-1',
          kind: 'thinking',
          text: '先核对当前布局层级与交互入口，再整理验收清单。',
          startedAt: '2026-12-28T10:00:00.000Z',
          updatedAt: '2026-12-28T10:00:02.000Z',
        },
        {
          id: 'trace-tool-1',
          kind: 'tool',
          toolCallId: 'call-alma-1',
          title: '读取工作台布局与测试断言',
          toolKind: 'read',
          status: 'completed',
          startedAt: '2026-12-28T10:00:02.000Z',
          completedAt: '2026-12-28T10:00:03.000Z',
        },
      ],
      usageUsed: 26400,
      usageSize: 1000000,
    });

    // 选中「进行中」对话：主工作台展示无框排版对话流 + 一行轻轨迹 + 悬浮 Composer + 右缘竖条（抽屉收起）
    await page.getByTestId(`fleet-run-${activeRunId}`).click();
    await page.getByTestId('coordinator-reply-text-turn-alma-demo-1').waitFor({ state: 'visible' });
    await page.getByTestId('coordinator-usage').waitFor({ state: 'visible' });
    expect(await page.getByTestId('dispatch-progress-panel').count()).toBe(0);

    // ---------- 步骤 7a：Composer 一体化模型与思考强度面板（零原生 select + 真实切换 + 视口零裁剪 + 2 张展开态截图） ----------
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.getByTestId('theme-dark').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    expect(
      await page.locator('[data-testid="coordinator-panel"] select, [data-testid="coordinator-config-bar"] select').count(),
    ).toBe(0);

    const pickerTrigger = page.getByTestId('coordinator-model-picker-trigger');
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="coordinator-model-picker-trigger"]');
        return el?.getAttribute('data-model') === 'gemini-4-neon' && el?.getAttribute('data-effort') === 'high';
      },
      undefined,
      { timeout: 15_000 },
    );
    expect(await pickerTrigger.textContent()).toContain('Gemini Neon');
    expect(await pickerTrigger.textContent()).toContain('高思考');
    expect(await page.getByTestId('coordinator-refresh-catalog').count()).toBe(0);

    const assertPopoverInViewport = async () => {
      const box = await page.getByTestId('coordinator-model-popover').boundingBox();
      expect(box).toBeTruthy();
      expect(box!.x, '面板左边缘不得超出视口').toBeGreaterThanOrEqual(0);
      expect(box!.y, '面板顶边缘不得超出视口').toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width, '面板右边缘不得横向溢出视口').toBeLessThanOrEqual(1600);
      expect(box!.y + box!.height, '面板底边缘不得纵向被裁剪').toBeLessThanOrEqual(1000);
      return page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    };

    await pickerTrigger.click();
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'visible' });
    expect(await assertPopoverInViewport()).toBe(true);

    const modelBadgeChecks: Array<[string, string, string]> = [
      ['gemini-4-neon', 'Gemini Neon', '#6 · 75.3分'],
      ['gemini-4-carbon', 'Gemini Carbon', '#7 · 75分'],
      ['gemini-4-helium', 'Gemini Helium', '#10 · 73.4分'],
      ['gemini-4-hydrogen', 'Gemini Hydrogen', '#16 · 71.3分'],
      ['claude-opus-5-5', 'Claude Opus 5.5', '#5 · 76.5分'],
    ];
    for (const [modelId, modelName, rankScore] of modelBadgeChecks) {
      const optionText = (await page.getByTestId(`model-option-${modelId}`).textContent()) ?? '';
      expect(optionText).toContain(modelName);
      expect(optionText).toContain(rankScore);
    }
    expect(
      await page.getByTestId('model-option-gemini-4-neon').getAttribute('aria-selected'),
    ).toBe('true');
    expect(await page.getByTestId('model-option-gemini-locked').isDisabled()).toBe(true);
    expect(await page.locator('[role="listbox"] [role="option"]').count()).toBe(6);

    // 点击档位立即生效且面板保持展开
    await page.getByTestId('effort-option-low').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="coordinator-model-picker-trigger"]')
          ?.getAttribute('data-effort') === 'low',
    );
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'visible' });
    expect(await page.getByTestId('coordinator-effort-current').textContent()).toBe('低思考');

    // 滑块键盘步进（自定义 role="slider"）保持面板展开并立即生效
    await page.getByTestId('coordinator-effort-slider').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="coordinator-model-picker-trigger"]')
          ?.getAttribute('data-effort') === 'medium',
    );
    expect(await page.getByTestId('coordinator-model-popover').count()).toBe(1);

    await page.getByTestId('effort-option-high').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="coordinator-model-picker-trigger"]')
          ?.getAttribute('data-effort') === 'high',
    );

    // 切换模型：自动收起面板并落库到服务端快照
    await page.getByTestId('model-option-gemini-4-carbon').click();
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'hidden' });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="coordinator-model-picker-trigger"]')
          ?.getAttribute('data-model') === 'gemini-4-carbon',
    );
    const afterCarbonSnapshot = await getSnapshot();
    expect(afterCarbonSnapshot.runs[activeRunId]?.coordinatorModel).toBe('gemini-4-carbon');
    expect(afterCarbonSnapshot.runs[activeRunId]?.coordinatorEffort).toBe('high');

    // 切回 Gemini Neon 后展开，拍摄 Alma Graphite 暗色展开态
    await pickerTrigger.click();
    await page.getByTestId('model-option-gemini-4-neon').click();
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'hidden' });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="coordinator-model-picker-trigger"]')
          ?.getAttribute('data-model') === 'gemini-4-neon',
    );

    await fs.mkdir(ASSETS_DIR, { recursive: true });
    const pickerDark = path.join(ASSETS_DIR, 'task-010-model-picker-dark.png');
    const pickerLight = path.join(ASSETS_DIR, 'task-010-model-picker-light.png');

    // 等待前序切换 Toast 自动消退（4.2s），保证展开态截图干净无遮挡
    await page.waitForTimeout(4500);
    if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== 'dark') {
      await page.getByTestId('theme-dark').click();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    }
    await pickerTrigger.click();
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'visible' });
    expect(await assertPopoverInViewport()).toBe(true);
    await page.waitForTimeout(300);
    await page.screenshot({ path: pickerDark, type: 'png' });

    // 切换亮色时点击主题按钮自动收起面板，再次打开后拍摄 Alma Alabaster 亮色展开态
    await page.getByTestId('theme-light').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'hidden' });
    await pickerTrigger.click();
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'visible' });
    expect(await assertPopoverInViewport()).toBe(true);
    await page.waitForTimeout(300);
    await page.screenshot({ path: pickerLight, type: 'png' });

    for (const file of [pickerDark, pickerLight]) {
      expect(readPngSize(file), `${path.basename(file)} 必须为 1600×1000`).toEqual({
        width: 1600,
        height: 1000,
      });
    }

    await page.keyboard.press('Escape');
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'hidden' });
    await page.getByTestId('theme-dark').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');

    // ---------- 步骤 7b：Composer 粒子滑块保留 + TASK-016 极简建项与策略管理全链路 ----------
    expect(await page.locator('select').count()).toBe(0);

    const countCanvasParticles = async (testId: string) =>
      await page!.evaluate((id) => {
        const canvas = document.querySelector(`[data-testid="${id}"]`) as HTMLCanvasElement | null;
        if (!canvas || canvas.width === 0 || canvas.height === 0) return 0;
        const ctx = canvas.getContext('2d');
        if (!ctx) return 0;
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let painted = 0;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] > 0) painted += 1;
        }
        return painted;
      }, testId);

    // ---------- 步骤 7b-1：TASK-014B 粒子滑块保留在总控对话底部 CoordinatorModelPicker（拖拽 + 吸附 + 粒子 + 暗色实拍） ----------
    await pickerTrigger.click();
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'visible' });
    const composerEffortSlider = page.getByTestId('coordinator-effort-slider');
    const composerEffortTrack = page.getByTestId('coordinator-effort-slider-track');
    await page.getByTestId('effort-option-high').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="coordinator-effort-slider"]')
          ?.getAttribute('data-value') === 'high',
    );
    expect(await composerEffortTrack.getAttribute('data-particle-active')).toBe('false');
    const trackBox = await composerEffortTrack.boundingBox();
    expect(trackBox).toBeTruthy();
    const startX = trackBox!.x + 14;
    const usableW = trackBox!.width - 28;
    await page.mouse.move(startX, trackBox!.y + trackBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(startX + 0.37 * usableW, trackBox!.y + trackBox!.height / 2, { steps: 6 });
    const dragRatio = Number(await composerEffortSlider.getAttribute('data-ratio'));
    expect(Math.abs(dragRatio - 0.37)).toBeLessThan(0.02);
    expect(await composerEffortSlider.getAttribute('data-value')).toBe('high');
    await page.mouse.up();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="coordinator-effort-slider"]')
          ?.getAttribute('data-value') === 'medium',
    );
    expect(await composerEffortTrack.getAttribute('data-particle-active')).toBe('false');

    await page.getByTestId('effort-option-xhigh').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="coordinator-effort-slider"]')
          ?.getAttribute('data-value') === 'xhigh',
    );
    expect(await composerEffortTrack.getAttribute('data-particle-active')).toBe('true');
    // 等待前序思考强度切换 Toast 自动消退，保证滑块面板实拍干净无遮挡
    await page.waitForTimeout(4500);
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'visible' });
    expect(await composerEffortTrack.getAttribute('data-particle-active')).toBe('true');
    expect(await countCanvasParticles('coordinator-effort-slider-particles')).toBeGreaterThan(30);
    expect(await assertPopoverInViewport()).toBe(true);
    const task014bComposerSliderDark = path.join(
      ASSETS_DIR,
      'task-014b-composer-slider-dark.png',
    );
    await page.screenshot({ path: task014bComposerSliderDark, type: 'png' });
    expect(readPngSize(task014bComposerSliderDark)).toEqual({ width: 1600, height: 1000 });

    await page.keyboard.press('Escape');
    await page.getByTestId('coordinator-model-popover').waitFor({ state: 'hidden' });

    // ---------- 步骤 7b-2：TASK-016 极简一屏新建项目 + 策略草稿跳转往返 + 设置页策略管理 + 项目配置轻弹窗 ----------
    const task016DarkNewProject = path.join(ASSETS_DIR, 'task-016-minimal-new-project-dark.png');
    const task016LightNewProject = path.join(ASSETS_DIR, 'task-016-minimal-new-project-light.png');
    const task016DarkSettings = path.join(ASSETS_DIR, 'task-016-strategy-settings-dark.png');

    const waitNoToasts = async () => {
      await page.waitForFunction(
        () => document.querySelectorAll('[role="status"]').length === 0,
        undefined,
        { timeout: 10_000 },
      );
    };
    const setThemeViaDomClick = async (theme: 'dark' | 'light') => {
      await page.evaluate((t) => {
        (document.querySelector(`[data-testid="theme-${t}"]`) as HTMLButtonElement | null)?.click();
      }, theme);
      await page.waitForFunction((t) => document.documentElement.dataset.theme === t, theme);
    };

    const snapBeforeStrategies = await getSnapshot();
    const seededDefaultStrategy = Object.values(snapBeforeStrategies.strategies ?? {}).find(
      (s) => s.isDefault,
    );
    expect(seededDefaultStrategy, '服务端应自动播种默认协作策略').toBeTruthy();
    const defaultStrategyId = seededDefaultStrategy!.id;

    const secondStrategyName = 'Qoder 高效执行策略';
    await sendCommand('strategy.create', {
      name: secondStrategyName,
      coordinatorProvider: 'qoderclicn',
      coordinatorModel: 'kmodel',
      coordinatorEffort: 'xhigh',
      availableProviders: ['qoderclicn', 'agy', 'workbuddy'],
      allowedModelsByProvider: {
        qoderclicn: ['auto', 'kmodel', 'qmodel_latest'],
        agy: ['gemini-4-neon', 'gemini-4-carbon'],
        workbuddy: ['wb-pro'],
      },
      permissionMode: 'GRADED',
      autoApprovePlan: false,
    });
    const secondStrategyId = await (async () => {
      let found = '';
      await expect
        .poll(async () => {
          const snap = await getSnapshot();
          const hit = Object.values(snap.strategies ?? {}).find((s) => s.name === secondStrategyName);
          found = hit?.id ?? '';
          return found;
        })
        .not.toBe('');
      return found;
    })();

    const repoDir2 = path.join(baseDir, '策略二建项仓库');
    await fs.mkdir(repoDir2, { recursive: true });
    await runGit(['init', '-b', 'main'], { cwd: repoDir2 });
    await runGit(['config', 'user.email', 'cp4-browser@switchboard.local'], { cwd: repoDir2 });
    await runGit(['config', 'user.name', 'Switchboard CP4 Browser'], { cwd: repoDir2 });
    await runGit(['config', 'core.autocrlf', 'false'], { cwd: repoDir2 });
    await fs.writeFile(path.join(repoDir2, 'README.md'), '# 策略二建项验证仓库\n', 'utf8');
    await runGit(['add', '.'], { cwd: repoDir2 });
    await runGit(['commit', '-m', 'chore: init second strategy repo'], { cwd: repoDir2 });

    await page.getByTestId('sidebar-new-project').click();
    const newProjectDialog = page.getByTestId('outer-new-project-dialog');
    await newProjectDialog.waitFor({ state: 'visible' });
    expect(await page.locator('select').count()).toBe(0);

    const strategySelect = page.getByTestId('new-project-strategy-select');
    await strategySelect.click();
    await page.locator('[data-slot="select-content"]').waitFor({ state: 'visible' });
    await page.getByTestId(`new-project-strategy-select-option-${secondStrategyId}`).click();
    await page.locator('[data-slot="select-content"]').waitFor({ state: 'detached' });
    expect(await strategySelect.getAttribute('data-value')).toBe(secondStrategyId);
    const cliSummaryText = await page.getByTestId('new-project-strategy-cli-summary').innerText();
    expect(cliSummaryText).toContain('总控：');
    expect(cliSummaryText).toContain('执行池：');
    expect(cliSummaryText).toContain('Qoder CN');

    // 极简断言：无白名单复选框墙、无权限模式、无验证命令、无共享记忆复选框
    expect(await page.locator('[data-testid^="allowed-model-checkbox-"]').count()).toBe(0);
    expect(await page.getByTestId('new-project-verify').count()).toBe(0);
    expect(await page.getByTestId('new-project-permission').count()).toBe(0);
    expect(await page.getByTestId('new-project-sync-memory').count()).toBe(0);

    await page.getByTestId('new-project-repo').fill(repoDir2);
    await page.getByTestId('new-project-inspect-folder').click();
    await page.getByTestId('folder-status-git-ready').waitFor({ state: 'visible' });
    await page.getByTestId('new-project-name').fill('极简策略建项演示仓库');
    await page.getByTestId('new-project-branch').fill('main');

    const measureDialogFit = async (width: number, height: number) => {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(250);
      return await newProjectDialog.evaluate((node) => {
        const submit = document.querySelector('[data-testid="new-project-submit"]') as HTMLButtonElement | null;
        const dialogRect = node.getBoundingClientRect();
        const submitRect = submit?.getBoundingClientRect();
        return {
          scrollHeight: node.scrollHeight,
          clientHeight: node.clientHeight,
          dialogTop: dialogRect.top,
          dialogBottom: dialogRect.bottom,
          submitTop: submitRect?.top ?? -1,
          submitBottom: submitRect?.bottom ?? Number.POSITIVE_INFINITY,
          viewportHeight: window.innerHeight,
          submitDisabled: submit?.disabled ?? true,
        };
      });
    };
    const fit1600 = await measureDialogFit(1600, 1000);
    expect(fit1600.scrollHeight).toBeLessThanOrEqual(fit1600.clientHeight + 2);
    expect(fit1600.dialogTop).toBeGreaterThanOrEqual(0);
    expect(fit1600.dialogBottom).toBeLessThanOrEqual(fit1600.viewportHeight);
    expect(fit1600.submitTop).toBeGreaterThanOrEqual(0);
    expect(fit1600.submitBottom).toBeLessThanOrEqual(fit1600.viewportHeight);
    expect(fit1600.submitDisabled).toBe(false);

    const fit1280 = await measureDialogFit(1280, 800);
    expect(fit1280.scrollHeight).toBeLessThanOrEqual(fit1280.clientHeight + 2);
    expect(fit1280.dialogTop).toBeGreaterThanOrEqual(0);
    expect(fit1280.dialogBottom).toBeLessThanOrEqual(fit1280.viewportHeight);
    expect(fit1280.submitTop).toBeGreaterThanOrEqual(0);
    expect(fit1280.submitBottom).toBeLessThanOrEqual(fit1280.viewportHeight);
    expect(fit1280.submitDisabled).toBe(false);

    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.waitForTimeout(250);
    await waitNoToasts();
    await page.screenshot({ path: task016DarkNewProject, type: 'png' });
    expect(readPngSize(task016DarkNewProject)).toEqual({ width: 1600, height: 1000 });

    // 亮色截图保持收起态整窗干净呈现，展示与暗色一致的 Alma 极简双主题体验
    await setThemeViaDomClick('light');
    await page.waitForTimeout(300);
    await page.screenshot({ path: task016LightNewProject, type: 'png' });
    expect(readPngSize(task016LightNewProject)).toEqual({ width: 1600, height: 1000 });
    await setThemeViaDomClick('dark');

    // 点击下拉项右侧 action 按钮：仅跳转设置页展开目标策略，不误改选中值、不丢草稿
    await strategySelect.click();
    await page.locator('[data-slot="select-content"]').waitFor({ state: 'visible' });
    await page.getByTestId(`strategy-option-detail-${secondStrategyId}`).click();
    await newProjectDialog.waitFor({ state: 'hidden' });
    await page.getByTestId('collaboration-strategy-section').waitFor({ state: 'visible' });
    await page.getByTestId('settings-return-new-project-banner').waitFor({ state: 'visible' });
    await page.waitForFunction(
      (id) => document.querySelector(`[data-testid="strategy-card-${id}"]`)?.getAttribute('data-expanded') === 'true',
      secondStrategyId,
    );
    const s2Editor = page.getByTestId(`strategy-editor-${secondStrategyId}`);
    await s2Editor.waitFor({ state: 'visible' });

    // 横向引擎 Tab：仅渲染当前 Tab 1 个引擎白名单；TRAE 免白名单提示且保存时不写 trae 键
    await s2Editor.getByTestId('strategy-whitelist-tab-qoderclicn').click();
    await s2Editor.getByTestId('strategy-whitelist-panel-qoderclicn').waitFor({ state: 'visible' });
    expect(await s2Editor.getByTestId('strategy-whitelist-panel-agy').count()).toBe(0);
    await s2Editor.getByTestId('allowed-model-checkbox-qoderclicn-qmodel_latest').click();
    await s2Editor.getByTestId('strategy-available-checkbox-trae').click();
    await s2Editor.getByTestId('strategy-whitelist-tab-trae').click();
    await s2Editor.getByTestId('trae-whitelist-note').waitFor({ state: 'visible' });
    expect(await s2Editor.getByTestId('strategy-whitelist-panel-trae').count()).toBe(0);
    await s2Editor.getByTestId('strategy-whitelist-tab-qoderclicn').click();

    // 滚动使顶部提示条、摘要卡与展开编辑器整齐入镜
    await page.getByTestId('settings-return-new-project-banner').evaluate((node) => {
      let scroller: HTMLElement | null = node.parentElement;
      while (scroller && scroller.scrollHeight <= scroller.clientHeight + 4) {
        scroller = scroller.parentElement;
      }
      if (scroller) {
        const nodeRect = node.getBoundingClientRect();
        const scRect = scroller.getBoundingClientRect();
        scroller.scrollTop += nodeRect.top - scRect.top - 12;
      }
    });
    await page.waitForTimeout(300);
    await waitNoToasts();
    await page.screenshot({ path: task016DarkSettings, type: 'png' });
    expect(readPngSize(task016DarkSettings)).toEqual({ width: 1600, height: 1000 });

    await s2Editor.getByTestId('strategy-editor-save').click();
    await expect
      .poll(async () => {
        const snap = await getSnapshot();
        const s = snap.strategies?.[secondStrategyId] as
          | { allowedModelsByProvider?: Record<string, string[]> }
          | undefined;
        return s?.allowedModelsByProvider;
      })
      .toMatchObject({ qoderclicn: ['auto', 'kmodel'] });
    const updatedWhitelist = (await getSnapshot()).strategies?.[secondStrategyId] as
      | { allowedModelsByProvider?: Record<string, string[]> }
      | undefined;
    expect(updatedWhitelist?.allowedModelsByProvider).not.toHaveProperty('trae');

    // 设置页 UI 新建策略、复制、内联二次确认删除（不调用 window.confirm）
    await page.getByTestId('strategy-create-button').click();
    const newEditor = page.getByTestId('strategy-editor-new');
    await newEditor.waitFor({ state: 'visible' });
    await newEditor.getByTestId('strategy-field-name').fill('E2E 新建验证策略');
    await newEditor.getByTestId('strategy-editor-save').click();
    let createdUiStrategyId = '';
    await expect
      .poll(async () => {
        const snap = await getSnapshot();
        const hit = Object.values(snap.strategies ?? {}).find((s) => s.name === 'E2E 新建验证策略');
        createdUiStrategyId = hit?.id ?? '';
        return createdUiStrategyId;
      })
      .not.toBe('');

    await page.getByTestId(`strategy-duplicate-${createdUiStrategyId}`).click();
    let duplicatedStrategyId = '';
    await expect
      .poll(async () => {
        const snap = await getSnapshot();
        const hit = Object.values(snap.strategies ?? {}).find((s) => s.name === 'E2E 新建验证策略 副本');
        duplicatedStrategyId = hit?.id ?? '';
        return duplicatedStrategyId;
      })
      .not.toBe('');

    for (const idToDelete of [duplicatedStrategyId, createdUiStrategyId]) {
      await page.getByTestId(`strategy-delete-${idToDelete}`).click();
      await page.getByTestId(`strategy-delete-confirm-${idToDelete}`).waitFor({ state: 'visible' });
      await page.getByTestId(`strategy-delete-confirm-button-${idToDelete}`).click();
      await expect
        .poll(async () => !(await getSnapshot()).strategies?.[idToDelete])
        .toBe(true);
    }

    // 一键返回新建项目：草稿（路径、名称、分支、选中策略）完整恢复
    await page.getByTestId('settings-return-new-project-button').click();
    await newProjectDialog.waitFor({ state: 'visible' });
    await page.getByTestId('settings-return-new-project-banner').waitFor({ state: 'detached' });
    expect(await page.getByTestId('new-project-repo').inputValue()).toBe(repoDir2);
    expect(await page.getByTestId('new-project-name').inputValue()).toBe('极简策略建项演示仓库');
    expect(await page.getByTestId('new-project-branch').inputValue()).toBe('main');
    expect(await strategySelect.getAttribute('data-value')).toBe(secondStrategyId);
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-testid="new-project-submit"]') as HTMLButtonElement | null;
      return Boolean(b && !b.disabled);
    });
    await page.getByTestId('new-project-submit').click();
    await newProjectDialog.waitFor({ state: 'hidden' });
    let newProjectId = '';
    await expect
      .poll(async () => {
        const snap = await getSnapshot();
        const hit = Object.values(snap.projects).find((p) => p.repoPath === repoDir2);
        newProjectId = hit?.id ?? '';
        return newProjectId;
      })
      .not.toBe('');
    const createdProject = (await getSnapshot()).projects[newProjectId]!;
    expect(createdProject.strategyId).toBe(secondStrategyId);
    expect(createdProject.coordinatorProvider).toBe('qoderclicn');

    // 左栏项目胶囊 ··· → 项目配置…：换绑策略 + 更新验证命令
    const openProjectConfig = async () => {
      await page.getByTestId(`project-menu-button-${newProjectId}`).click();
      const menu = page.getByTestId(`project-action-menu-${newProjectId}`);
      await menu.waitFor({ state: 'visible' });
      expect(await menu.locator('[role="menuitem"]').first().getAttribute('data-testid')).toBe(
        `project-config-action-${newProjectId}`,
      );
      await page.getByTestId(`project-config-action-${newProjectId}`).click();
      await page.getByTestId('project-config-dialog').waitFor({ state: 'visible' });
    };

    await openProjectConfig();
    expect(await page.getByTestId('project-config-strategy-select').getAttribute('data-value')).toBe(
      secondStrategyId,
    );
    // 项目配置内选项右侧详情按钮跳设置页（无建项草稿提示条）
    await page.getByTestId('project-config-strategy-select').click();
    await page.locator('[data-slot="select-content"]').waitFor({ state: 'visible' });
    await page.getByTestId(`project-config-option-detail-${defaultStrategyId}`).click();
    await page.getByTestId('project-config-dialog').waitFor({ state: 'hidden' });
    await page.getByTestId('collaboration-strategy-section').waitFor({ state: 'visible' });
    expect(await page.getByTestId('settings-return-new-project-banner').count()).toBe(0);

    await openProjectConfig();
    await page.getByTestId('project-config-strategy-select').click();
    await page.locator('[data-slot="select-content"]').waitFor({ state: 'visible' });
    await page.getByTestId(`project-config-strategy-select-option-${defaultStrategyId}`).click();
    await page.locator('[data-slot="select-content"]').waitFor({ state: 'detached' });
    await page.getByTestId('project-config-verify-commands').fill('pnpm typecheck\npnpm test');
    await page.getByTestId('project-config-save').click();
    await page.getByTestId('project-config-dialog').waitFor({ state: 'hidden' });
    await expect
      .poll(async () => {
        const p = (await getSnapshot()).projects[newProjectId];
        return { strategyId: p?.strategyId, verifyCommands: p?.verifyCommands };
      })
      .toEqual({ strategyId: defaultStrategyId, verifyCommands: ['pnpm typecheck', 'pnpm test'] });

    // ---------- 步骤 7b-3：TASK-018 引擎默认折叠概览 + 自定义 ACP 全链路 + 双主题实拍 ----------
    const task018DarkSettings = path.join(ASSETS_DIR, 'task-018-settings-dark.png');
    const task018LightSettings = path.join(ASSETS_DIR, 'task-018-settings-light.png');
    await fs.mkdir(ASSETS_DIR, { recursive: true });
    if ((await page.getByTestId('settings-dismiss-draft-banner').count()) > 0) {
      await page.getByTestId('settings-dismiss-draft-banner').click();
    }
    await page.getByTestId('cli-settings-view').waitFor({ state: 'visible' });
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.waitForTimeout(250);

    const elevenBuiltinIds = [
      'agy',
      'qoderclicn',
      'qodercli',
      'workbuddy',
      'doubao',
      'claude',
      'codex',
      'opencode',
      'gemini',
      'dsh',
      'trae',
    ];
    for (const pid of elevenBuiltinIds) {
      await page.getByTestId(`provider-card-${pid}`).waitFor({ state: 'visible' });
      expect(await page.getByTestId(`provider-card-details-${pid}`).count()).toBe(0);
      expect(
        await page.getByTestId(`provider-card-toggle-${pid}`).getAttribute('aria-expanded'),
      ).toBe('false');
    }
    expect(await page.getByTestId('trae-bridge-guide-card').count()).toBe(0);
    const agyCompactBox = await page.getByTestId('provider-card-agy').boundingBox();
    expect(agyCompactBox?.height ?? 999, '折叠概览卡应保持紧凑 2~3 行高度').toBeLessThan(120);

    // 单卡展开 agy 后收起；再展开 trae 验证 3 步合规引导与只读模板归位，随后收起
    await page.getByTestId('provider-card-toggle-agy').click();
    await page.getByTestId('provider-card-details-agy').waitFor({ state: 'visible' });
    await page.getByTestId('provider-probe-source-agy').waitFor({ state: 'visible' });
    expect(await page.getByTestId('provider-card-details-claude').count()).toBe(0);
    await page.getByTestId('provider-card-toggle-agy').click();
    await page.getByTestId('provider-card-details-agy').waitFor({ state: 'detached' });

    await page.getByTestId('provider-card-toggle-trae').click();
    await page.getByTestId('trae-bridge-guide-card').waitFor({ state: 'visible' });
    const traeGuideText = await page.getByTestId('trae-bridge-guide-card').innerText();
    expect(traeGuideText).toContain('TRAE 桌面端合规接入引导');
    expect(traeGuideText).toContain('task_submit_handoff');
    const traeTemplateText = await page.getByTestId('trae-bridge-guide-template').innerText();
    expect(traeTemplateText).toContain('SWITCHBOARD_MCP_TOKEN');
    expect(traeTemplateText).toContain('<派发 TRAE 任务后在任务桥接卡片获取会话级令牌>');
    await page.getByTestId('provider-card-toggle-trae').click();
    await page.getByTestId('trae-bridge-guide-card').waitFor({ state: 'detached' });

    // 真实自定义 ACP mock：支持 --version 与 initialize / session/new NDJSON 握手
    const mockAcpScript = path.join(baseDir, 'mock-custom-acp.cjs');
    await fs.writeFile(
      mockAcpScript,
      [
        "const readline = require('node:readline');",
        "if (process.argv.includes('--version')) {",
        "  process.stdout.write('mock-custom-acp 1.4.0\\n');",
        '  process.exit(0);',
        '}',
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        '  const trimmed = line.trim();',
        '  if (!trimmed) return;',
        '  let msg;',
        '  try { msg = JSON.parse(trimmed); } catch { return; }',
        '  if (!msg || msg.id === undefined) return;',
        "  if (msg.method === 'initialize') {",
        '    process.stdout.write(JSON.stringify({',
        "      jsonrpc: '2.0', id: msg.id,",
        '      result: {',
        '        protocolVersion: 1,',
        "        agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false } },",
        "        agentInfo: { name: 'e2e-custom-acp', version: '1.4.0' },",
        '        authMethods: [],',
        '      },',
        "    }) + '\\n');",
        '  }',
        "  if (msg.method === 'session/new') {",
        '    process.stdout.write(JSON.stringify({',
        "      jsonrpc: '2.0', id: msg.id,",
        '      result: {',
        "        sessionId: 'e2e-custom-session-1',",
        '        configOptions: [{',
        "          id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'e2e-custom-model',",
        "          options: [{ value: 'e2e-custom-model', name: 'E2E 自定义模型' }],",
        '        }],',
        '      },',
        "    }) + '\\n');",
        '  }',
        '});',
      ].join('\n') + '\n',
      'utf8',
    );

    const customProviderId = 'custom-acp:e2e-agent';
    await page.getByTestId('custom-acp-add-button').click();
    await page.getByTestId('custom-acp-form').waitFor({ state: 'visible' });
    await page.getByTestId('custom-acp-name-input').fill('E2E 自定义 ACP 代理');
    await page.getByTestId('custom-acp-slug-input').fill('e2e-agent');
    await page.getByTestId('custom-acp-command-input').fill(process.execPath);
    await page.getByTestId('custom-acp-args-input').fill(`"${mockAcpScript}"`);

    await page.getByTestId('custom-acp-form-test').click();
    await expect
      .poll(
        async () => await page.getByTestId('custom-acp-test-result').getAttribute('data-ok'),
        { timeout: 20_000 },
      )
      .toBe('true');
    expect(await page.getByTestId('custom-acp-test-result').innerText()).toContain('ACP 握手通过');

    await page.getByTestId('custom-acp-form-save').click();
    await expect
      .poll(
        async () =>
          (
            (await getSnapshot()) as {
              customAcpProviders?: Record<string, { name?: string }>;
            }
          ).customAcpProviders?.[customProviderId]?.name,
      )
      .toBe('E2E 自定义 ACP 代理');
    await page.getByTestId('custom-acp-form').waitFor({ state: 'detached' });
    await page.getByTestId(`provider-card-${customProviderId}`).waitFor({ state: 'visible' });
    await expect
      .poll(async () => await page.getByTestId(`provider-card-${customProviderId}`).innerText())
      .toContain('E2E 自定义 ACP 代理');

    // 策略编辑器立即纳管自定义 ACP（展示用户名称），新建策略后摘要可见
    await page.getByTestId('strategy-create-button').click();
    const customEditor = page.getByTestId('strategy-editor-new');
    await customEditor.waitFor({ state: 'visible' });
    expect(
      await customEditor.getByTestId(`strategy-available-option-${customProviderId}`).innerText(),
    ).toContain('E2E 自定义 ACP 代理');
    expect(
      await customEditor
        .getByTestId(`strategy-coordinator-radio-${customProviderId}`)
        .isEnabled(),
    ).toBe(true);
    const customPoolCheckbox = customEditor.getByTestId(
      `strategy-available-checkbox-${customProviderId}`,
    );
    if (!(await customPoolCheckbox.isChecked())) {
      await customPoolCheckbox.click();
    }
    await customEditor.getByTestId('strategy-field-name').fill('E2E 自定义ACP协作策略');
    await customEditor.getByTestId('strategy-editor-save').click();
    let customStrategyId = '';
    await expect
      .poll(async () => {
        const snap = await getSnapshot();
        const hit = Object.values(snap.strategies ?? {}).find(
          (s) => s.name === 'E2E 自定义ACP协作策略',
        );
        customStrategyId = hit?.id ?? '';
        return customStrategyId;
      })
      .not.toBe('');
    await expect
      .poll(async () => await page.getByTestId(`strategy-card-${customStrategyId}`).innerText())
      .toContain('E2E 自定义 ACP 代理');

    // 新建项目弹窗策略预览立即显示自定义 ACP 用户名称
    await page.getByTestId('sidebar-new-project').click();
    const customNpDialog = page.getByTestId('outer-new-project-dialog');
    await customNpDialog.waitFor({ state: 'visible' });
    const customNpSelect = page.getByTestId('new-project-strategy-select');
    await customNpSelect.click();
    await page.locator('[data-slot="select-content"]').waitFor({ state: 'visible' });
    await page.getByTestId(`new-project-strategy-select-option-${customStrategyId}`).click();
    await page.locator('[data-slot="select-content"]').waitFor({ state: 'detached' });
    expect(await page.getByTestId('new-project-strategy-cli-summary').innerText()).toContain(
      'E2E 自定义 ACP 代理',
    );
    await page.getByTestId('new-project-cancel').click();
    await customNpDialog.waitFor({ state: 'hidden' });
    await waitNoToasts();

    // ---------- TASK-018C：折叠概览卡像素级等高 + 一键安装入口 + 实时安装日志面板双主题实拍 ----------
    const task018cDarkInstall = path.join(ASSETS_DIR, 'task-018c-install-dark.png');
    const task018cLightInstall = path.join(ASSETS_DIR, 'task-018c-install-light.png');
    await page.getByTestId('provider-card-claude').waitFor({ state: 'visible' });
    await page.getByTestId('provider-install-button-claude').waitFor({ state: 'visible' });
    await page.getByTestId('provider-install-button-codex').waitFor({ state: 'visible' });
    await page.getByTestId('provider-install-button-qodercli').waitFor({ state: 'visible' });
    expect(await page.getByTestId('provider-install-button-trae').count()).toBe(0);
    expect(await page.getByTestId('provider-install-button-agy').count()).toBe(0);

    const measureOverviewHeights = async () =>
      await Promise.all(
        elevenBuiltinIds.map(async (pid) => {
          const box = await page.getByTestId(`provider-card-${pid}`).boundingBox();
          return { id: pid, height: box?.height ?? 0 };
        }),
      );
    for (const viewport of [
      { width: 1280, height: 1000 },
      { width: 1600, height: 1000 },
    ]) {
      await page.setViewportSize(viewport);
      await page.waitForTimeout(200);
      const heights = await measureOverviewHeights();
      const values = heights.map((item) => item.height);
      const maxDiff = Math.max(...values) - Math.min(...values);
      expect(maxDiff, `概览卡等高（${viewport.width}px）：${JSON.stringify(heights)}`).toBeLessThanOrEqual(4);
    }
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.waitForTimeout(200);

    // 点击 claude 一键安装，展开原地实时安装日志面板（模拟数据经真实 HTTP 轮询返回）
    await page.getByTestId('provider-install-button-claude').click();
    await page.getByTestId('provider-install-panel-claude').waitFor({ state: 'visible' });
    await expect
      .poll(async () => await page.getByTestId('provider-install-logs-claude').innerText())
      .toContain('@zed-industries/claude-agent-acp');
    expect(await page.getByTestId('provider-install-button-claude').isDisabled()).toBe(true);

    await page.evaluate(() => {
      const group = document.querySelector('[data-testid="provider-group-acp"]');
      if (!group) return;
      let scroller = group.parentElement as HTMLElement | null;
      while (scroller && scroller.scrollHeight <= scroller.clientHeight + 4) {
        scroller = scroller.parentElement as HTMLElement | null;
      }
      if (!scroller) return;
      const gRect = group.getBoundingClientRect();
      const sRect = scroller.getBoundingClientRect();
      scroller.scrollTop += gRect.top - sRect.top - 8;
    });
    await page.waitForTimeout(300);
    await waitNoToasts();

    await setThemeViaDomClick('dark');
    await page.waitForTimeout(400);
    await page.screenshot({ path: task018cDarkInstall, type: 'png' });
    await setThemeViaDomClick('light');
    await page.waitForTimeout(400);
    await page.screenshot({ path: task018cLightInstall, type: 'png' });
    for (const file of [task018cDarkInstall, task018cLightInstall]) {
      expect(readPngSize(file), `${path.basename(file)} 必须为 1600×1000`).toEqual({
        width: 1600,
        height: 1000,
      });
    }

    // 截图后走取消端点并关闭日志面板，避免后台轮询干扰后续步骤
    await page.getByTestId('provider-install-cancel-claude').click();
    await expect
      .poll(async () => await page.getByTestId('provider-install-panel-claude').innerText())
      .toContain('已取消');
    await page.getByTestId('provider-install-close-claude').click();
    await page.getByTestId('provider-install-panel-claude').waitFor({ state: 'detached' });
    await setThemeViaDomClick('dark');

    // 展开 agy 展示展开层次，滚动定位使「折叠概览卡 + 已展开卡片 + 自定义 ACP 管理区」同框
    if ((await page.getByTestId('provider-card-toggle-agy').getAttribute('aria-expanded')) !== 'true') {
      await page.getByTestId('provider-card-toggle-agy').click();
    }
    await page.getByTestId('provider-card-details-agy').waitFor({ state: 'visible' });
    await page.evaluate(() => {
      const group = document.querySelector('[data-testid="provider-group-acp"]');
      const customCard = document.querySelector('[data-testid="custom-acp-card"]');
      if (!group || !customCard) return;
      let scroller = group.parentElement as HTMLElement | null;
      while (scroller && scroller.scrollHeight <= scroller.clientHeight + 4) {
        scroller = scroller.parentElement as HTMLElement | null;
      }
      if (!scroller) return;
      const gRect = group.getBoundingClientRect();
      const sRect = scroller.getBoundingClientRect();
      scroller.scrollTop += gRect.top - sRect.top - 8;
      const cRect = customCard.getBoundingClientRect();
      if (cRect.bottom > window.innerHeight - 12) {
        const overflow = cRect.bottom - (window.innerHeight - 12);
        const minScroll = scroller.scrollTop - (gRect.top - 52);
        scroller.scrollTop = Math.max(minScroll, scroller.scrollTop - overflow);
      }
    });
    await page.waitForTimeout(300);
    await waitNoToasts();

    await setThemeViaDomClick('dark');
    await page.waitForTimeout(400);
    await page.screenshot({ path: task018DarkSettings, type: 'png' });
    await setThemeViaDomClick('light');
    await page.waitForTimeout(400);
    await page.screenshot({ path: task018LightSettings, type: 'png' });
    for (const file of [task018DarkSettings, task018LightSettings]) {
      expect(readPngSize(file), `${path.basename(file)} 必须为 1600×1000`).toEqual({
        width: 1600,
        height: 1000,
      });
    }
    await setThemeViaDomClick('dark');

    // 恢复原 run 对话视图与暗色主题，保证后续历史截图与抽屉断言前置条件不变
    await page.getByTestId(`fleet-run-${runId}`).click();
    await page.getByTestId('coordinator-input').waitFor({ state: 'visible' });
    await setThemeViaDomClick('dark');
    await waitNoToasts();

    await page.waitForTimeout(300);
    await page.getByTestId('theme-dark').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.waitForTimeout(400);
    await page.screenshot({ path: workbenchDark, type: 'png' });
    await page.getByTestId('theme-light').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    await page.waitForTimeout(400);
    await page.screenshot({ path: workbenchLight, type: 'png' });

    // 为 PR 已开的对话补一条总控交付总结轮次，让检查点卡片与抽屉同屏呈现更真实
    await sendCommand('coordinator.startTurn', {
      runId,
      turnId: 'turn-alma-demo-2',
      userPrompt: '本轮任务已完成并通过验收，请确认 PR 与 CI 状态，并总结可合并的内容。',
      providerId: 'agy',
      model: 'gemini-4-neon',
      effort: 'high',
    });
    await sendCommand('coordinator.finishTurn', {
      runId,
      turnId: 'turn-alma-demo-2',
      status: 'COMPLETED',
      assistantText: [
        '本轮共完成 1 项任务并通过总控验收，已创建 **PR #42**，CI 检查全部通过。',
        '',
        '- 任务分支已合入集成分支，检查点已归档',
        '- 验收记录与执行轨迹已同步到共享记忆',
        '',
        '你可以直接合并到主分支，或继续在 PR 中评审。',
      ].join('\n'),
      traceItems: [
        {
          id: 'trace-think-2',
          kind: 'thinking',
          text: '汇总本轮任务验收状态与 PR 检查结果。',
          startedAt: '2026-12-28T10:05:00.000Z',
          updatedAt: '2026-12-28T10:05:01.000Z',
        },
        {
          id: 'trace-tool-2',
          kind: 'tool',
          toolCallId: 'call-alma-2',
          title: '核对 PR #42 与 CI 检查',
          toolKind: 'read',
          status: 'completed',
          startedAt: '2026-12-28T10:05:01.000Z',
          completedAt: '2026-12-28T10:05:02.000Z',
        },
      ],
      usageUsed: 31200,
      usageSize: 1000000,
    });

    // 切回 PR 已开的对话：主画布内联检查点验收卡片 + 右缘竖条展开派单进度抽屉 + 左栏底部 ··· 菜单展开
    await page.getByTestId(`fleet-run-${runId}`).click();
    await page.getByTestId('coordinator-reply-text-turn-alma-demo-2').waitFor({ state: 'visible' });
    await page.getByTestId('checkpoint-review-card').waitFor({ state: 'visible' });
    await page.getByTestId('toggle-progress-drawer').click();
    await page.getByTestId('dispatch-progress-panel').waitFor({ state: 'visible' });
    await page.getByTestId('progress-task-list').waitFor({ state: 'visible' });
    await page.getByTestId('scope-more-menu-button').click();
    await page.getByTestId('scope-more-menu').waitFor({ state: 'visible' });
    await page.getByTestId('theme-dark').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.waitForFunction(() => !document.querySelector('[data-testid="scope-more-menu"]'));
    await page.getByTestId('scope-more-menu-button').click();
    await page.getByTestId('scope-more-menu').waitFor({ state: 'visible' });
    await page.waitForTimeout(400);
    await page.screenshot({ path: drawerDark, type: 'png' });
    await page.getByTestId('theme-light').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    await page.waitForFunction(() => !document.querySelector('[data-testid="scope-more-menu"]'));
    await page.getByTestId('scope-more-menu-button').click();
    await page.getByTestId('scope-more-menu').waitFor({ state: 'visible' });
    await page.waitForTimeout(400);
    await page.screenshot({ path: drawerLight, type: 'png' });
    await page.keyboard.press('Escape');

    const bodyFinal = await page.evaluate(() => document.body.innerText);
    expect(bodyFinal).not.toContain(LINEAR_KEY);

    for (const file of [
      workbenchDark,
      workbenchLight,
      drawerDark,
      drawerLight,
      pickerDark,
      pickerLight,
    ]) {
      const size = readPngSize(file);
      expect(size, `${path.basename(file)} 必须为 1600×1000`).toEqual({ width: 1600, height: 1000 });
    }

    // 浏览器控制台错误仅记录不误伤（例如服务端重启瞬间 WebSocket 关闭日志）
    if (consoleErrors.length > 0) {
      // 仅用于交接文档排查，不包含任何明文密钥
      const sanitized = consoleErrors.join('\n').replaceAll(LINEAR_KEY, '[redacted]');
      expect(sanitized).not.toContain(LINEAR_KEY);
    }

    // ---------- 步骤 8：桌面态（注入模拟 window.switchboardDesktop）无边框标题栏、窗口控制、免填直连与 2 张实拍截图 ----------
    const serverBaseUrl = server!.baseUrl;
    const desktopContext = await browser!.newContext({
      viewport: { width: 1600, height: 1000 },
      colorScheme: 'dark',
      locale: 'zh-CN',
    });
    try {
      await desktopContext.addInitScript(
        ({ serverUrl, token }: { serverUrl: string; token: string }) => {
          const bridgeState = { maximized: false };
          const listeners = new Set<(value: boolean) => void>();
          const calls = { minimize: 0, toggleMaximize: 0, close: 0 };
          (window as unknown as Record<string, unknown>).__sbDesktopCalls = calls;
          window.switchboardDesktop = {
            isDesktop: true,
            platform: 'win32',
            getConnection: async () => ({ serverUrl, token }),
            pickFolder: async () => ({ cancelled: true }),
            openExternal: async () => true,
            getAppInfo: async () => ({
              version: '0.1.0',
              platform: 'win32',
              serverPort: Number(new URL(serverUrl).port),
              isPackaged: true,
            }),
            windowControls: {
              minimize: async () => {
                calls.minimize += 1;
              },
              toggleMaximize: async () => {
                calls.toggleMaximize += 1;
                bridgeState.maximized = !bridgeState.maximized;
                listeners.forEach((listener) => listener(bridgeState.maximized));
                return bridgeState.maximized;
              },
              close: async () => {
                calls.close += 1;
              },
              isMaximized: async () => bridgeState.maximized,
              onMaximizedChange: (listener: (value: boolean) => void) => {
                listeners.add(listener);
                return () => {
                  listeners.delete(listener);
                };
              },
            },
          };
        },
        { serverUrl: serverBaseUrl, token: SERVER_TOKEN },
      );

      const desktopPage = await desktopContext.newPage();
      await desktopPage.goto(
        `${webOrigin}/?serverUrl=${encodeURIComponent(serverBaseUrl)}&token=${encodeURIComponent(SERVER_TOKEN)}`,
      );

      // 明文 token 被自动清理，且通过桥接免填直连成功（不弹 ConnectDialog）
      await desktopPage.waitForFunction(() => !window.location.search.includes('token='));
      expect(desktopPage.url()).not.toContain('token=');
      expect(desktopPage.url()).toContain('serverUrl=');
      await desktopPage.waitForFunction(() => {
        const el = document.querySelector('[data-testid="fleet-tree"] [data-testid="scope-connection"]');
        return el?.getAttribute('data-status') === 'connected';
      });
      expect(await desktopPage.getByRole('dialog').count()).toBe(0);

      // 左上 Relay Gate 品牌标 + 左栏拖拽区与 no-drag 按钮
      const brandSvg = desktopPage.getByTestId('scope-brand').getByTestId('brand-mark');
      await brandSvg.waitFor({ state: 'visible' });
      expect(await brandSvg.locator('path').count()).toBe(3);
      expect(await brandSvg.getAttribute('fill')).toBe('currentColor');
      expect(await desktopPage.getByTestId('scope-brand').evaluate((el) => el.className)).toContain(
        'sb-no-drag',
      );
      expect(await desktopPage.getByTestId('scope-brand').evaluate((el) => el.parentElement?.className)).toContain(
        'sb-drag-region',
      );

      // 右上窗口控制组存在，header 可拖拽，按钮与徽标/悬浮竖条零重叠
      const controls = desktopPage.getByTestId('desktop-window-controls');
      await controls.waitFor({ state: 'visible' });
      expect(await desktopPage.locator('header').evaluate((el) => el.className)).toContain(
        'sb-drag-region',
      );

      const overlapCheck = await desktopPage.evaluate(() => {
        const boxOf = (el: Element) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const intersects = (a: ReturnType<typeof boxOf>, b: ReturnType<typeof boxOf>) =>
          a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        const controlsBox = boxOf(document.querySelector('[data-testid="desktop-window-controls"]')!);
        const badges = Array.from(
          document.querySelectorAll('[data-testid^="scope-"][data-testid$="-badge"], [data-testid="scope-final-review-button"]'),
        ).map(boxOf);
        const railEl = document.querySelector('[data-testid="floating-tool-rail"]');
        const railBox = railEl ? boxOf(railEl) : null;
        return {
          controlsBox,
          overlapsBadge: badges.some((b) => intersects(controlsBox, b)),
          overlapsRail: railBox ? intersects(controlsBox, railBox) : false,
        };
      });
      expect(overlapCheck.controlsBox.right).toBeLessThanOrEqual(1600);
      expect(overlapCheck.controlsBox.top).toBeGreaterThanOrEqual(0);
      expect(overlapCheck.overlapsBadge).toBe(false);
      expect(overlapCheck.overlapsRail).toBe(false);

      // 最小化、最大化/还原（状态同步切换图标 aria-label）、双击子按钮不冒泡、关闭至托盘回调
      const minBtn = desktopPage.getByTestId('window-minimize-button');
      const maxBtn = desktopPage.getByTestId('window-maximize-button');
      const closeBtn = desktopPage.getByTestId('window-close-button');
      expect(await minBtn.getAttribute('aria-label')).toBe('最小化');
      expect(await closeBtn.getAttribute('title')).toBe('关闭窗口（最小化到托盘）');
      await desktopPage.waitForFunction(
        () => document.querySelector('[data-testid="window-maximize-button"]')?.getAttribute('aria-label') === '最大化',
      );

      await minBtn.click();
      await desktopPage.waitForFunction(
        () => (window as unknown as { __sbDesktopCalls: { minimize: number } }).__sbDesktopCalls.minimize === 1,
      );

      await maxBtn.click();
      await desktopPage.waitForFunction(
        () => document.querySelector('[data-testid="window-maximize-button"]')?.getAttribute('aria-label') === '还原',
      );
      await maxBtn.click();
      await desktopPage.waitForFunction(
        () => document.querySelector('[data-testid="window-maximize-button"]')?.getAttribute('aria-label') === '最大化',
      );

      await minBtn.dblclick();
      const callsAfterMinDbl = await desktopPage.evaluate(
        () => (window as unknown as { __sbDesktopCalls: { minimize: number; toggleMaximize: number } }).__sbDesktopCalls,
      );
      expect(callsAfterMinDbl.toggleMaximize).toBe(2);

      await closeBtn.click();
      await desktopPage.waitForFunction(
        () => (window as unknown as { __sbDesktopCalls: { close: number } }).__sbDesktopCalls.close === 1,
      );

      // 选中带完整排版轮次的「进行中」对话，实拍桌面态暗/亮 1600×1000 主工作台
      await desktopPage.getByTestId(`fleet-run-${activeRunId}`).click();
      await desktopPage.getByTestId('coordinator-reply-text-turn-alma-demo-1').waitFor({ state: 'visible' });
      await desktopPage.getByTestId('coordinator-usage').waitFor({ state: 'visible' });
      expect(await desktopPage.getByTestId('dispatch-progress-panel').count()).toBe(0);

      const desktopDark = path.join(ASSETS_DIR, 'task-012-desktop-ui-dark.png');
      const desktopLight = path.join(ASSETS_DIR, 'task-012-desktop-ui-light.png');

      await desktopPage.getByTestId('theme-dark').click();
      await desktopPage.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
      await desktopPage.waitForTimeout(500);
      await desktopPage.screenshot({ path: desktopDark, type: 'png' });

      await desktopPage.getByTestId('theme-light').click();
      await desktopPage.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await desktopPage.waitForTimeout(500);
      await desktopPage.screenshot({ path: desktopLight, type: 'png' });

      for (const file of [desktopDark, desktopLight]) {
        expect(readPngSize(file), `${path.basename(file)} 必须为 1600×1000`).toEqual({
          width: 1600,
          height: 1000,
        });
      }

      // 设置页默认折叠高级区内展示桌面客户端运行信息，首屏极简不污染
      await desktopPage.getByTestId('theme-dark').click();
      await desktopPage.getByTestId('scope-view-settings').click();
      expect(await desktopPage.getByTestId('desktop-runtime-info').count()).toBe(0);
      await desktopPage.getByTestId('settings-advanced-toggle').click();
      const runtimeInfo = desktopPage.getByTestId('desktop-runtime-info');
      await runtimeInfo.waitFor({ state: 'visible' });
      expect(await runtimeInfo.textContent()).toContain('桌面客户端运行状态');
      expect(await runtimeInfo.textContent()).toContain('v0.1.0');
      expect(await runtimeInfo.textContent()).toContain('内置服务端口');
      expect(await runtimeInfo.textContent()).toContain('系统托盘');
    } finally {
      await desktopContext.close();
    }
  });

  it('TASK-020 离线 Mock OpenAI-Compatible 直连 API 提供商：DPAPI 零明文 + 模型拉取 AIHOT + 混编策略 + api-agent 总控/Worker/审查审批合入全链路 + 暗亮实拍', async () => {
    await assertFreshWebBuild();
    const executablePath = resolveBrowserExecutable();
    const SECRET_KEY = 'sk-e2e-secret-9999';
    const CHANNEL_SLUG = 'e2e-mock';
    const API_PROVIDER_ID = `api:${CHANNEL_SLUG}`;
    const CHANNEL_NAME = 'E2E Mock 直连';
    const STRATEGY_NAME = 'API 与 CLI 混编策略';
    const TASK_ID = 'task-e2e-020';

    const baseDir = await makeTempDir('sb-task020-e2e-中文');
    const repoDir = path.join(baseDir, '直连中文业务仓');
    const worktreeRoot = path.join(baseDir, 'wt-root');
    const memoryRootDir = path.join(baseDir, 'memory');
    const cacheDir = path.join(baseDir, 'cache');
    const dbPath = path.join(baseDir, 'db', 'events.sqlite');
    const secretFile = path.join(baseDir, 'secrets', 'credentials.dpapi.json');
    await fs.mkdir(repoDir, { recursive: true });

    await runGit(['init', '-b', 'main'], { cwd: repoDir });
    await runGit(['config', 'user.email', 'task020@switchboard.local'], { cwd: repoDir });
    await runGit(['config', 'user.name', 'TASK-020 E2E'], { cwd: repoDir });
    await runGit(['config', 'core.autocrlf', 'false'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# TASK-020 中文仓库\n', 'utf8');
    await runGit(['add', '.'], { cwd: repoDir });
    await runGit(['commit', '-m', 'chore: init repo'], { cwd: repoDir });

    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(
      path.join(cacheDir, 'aihot-coding-leaderboard.json'),
      JSON.stringify({
        source: 'http://127.0.0.1/offline-aihot.md',
        category: 'coding',
        fetchedAt: new Date().toISOString(),
        stale: false,
        entries: [{ rank: 3, model: 'deepseek-chat', vendor: 'DeepSeek', score: 88.5 }],
      }),
      'utf8',
    );

    // ---------- 本机离线 Mock OpenAI-Compatible HTTP 服务 ----------
    let mockCallSeq = 0;
    const chatRequestMeta: Array<{ model: string; isWorker: boolean; kind: string }> = [];
    const modelsAuthHeaders: string[] = [];

    const writeSseResponse = (
      res: http.ServerResponse,
      modelId: string,
      payload:
        | { text: string }
        | { tool: { callId: string; name: string; args: Record<string, unknown> } },
    ) => {
      const id = `chatcmpl-e2e-${++mockCallSeq}`;
      const created = Math.floor(Date.now() / 1000);
      const base = { id, object: 'chat.completion.chunk', created, model: modelId };
      const firstDelta =
        'tool' in payload
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: payload.tool.callId,
                  type: 'function',
                  function: {
                    name: payload.tool.name,
                    arguments: JSON.stringify(payload.tool.args),
                  },
                },
              ],
            }
          : { role: 'assistant', content: payload.text };
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: firstDelta, finish_reason: null }] })}\n\n`);
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: 'tool' in payload ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const mockHttpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        modelsAuthHeaders.push(String(req.headers.authorization ?? ''));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'deepseek-chat', object: 'model', created: 1, owned_by: 'deepseek' },
              { id: 'deepseek-reasoner', object: 'model', created: 1, owned_by: 'deepseek' },
              { id: 'mock-pulled-pro', object: 'model', created: 1, owned_by: 'deepseek' },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        let rawBody = '';
        for await (const chunk of req) rawBody += String(chunk);
        const body = JSON.parse(rawBody) as {
          model?: string;
          messages?: Array<{ role?: string; content?: unknown }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        const messages = body.messages ?? [];
        const isWorker = Boolean(
          body.tools?.some((toolDef) => toolDef.function?.name === 'write_file'),
        );
        const modelId = body.model ?? 'deepseek-chat';
        const messageText = (m: { content?: unknown }) => JSON.stringify(m.content ?? '');

        if (isWorker) {
          const toolResults = messages.filter((m) => m.role === 'tool').length;
          chatRequestMeta.push({ model: modelId, isWorker, kind: `tool-step-${toolResults}` });
          if (toolResults === 0) {
            writeSseResponse(res, modelId, {
              tool: {
                callId: 'call_w_write_1',
                name: 'write_file',
                args: { path: 'feature.txt', content: 'built-by-task-020\n' },
              },
            });
          } else if (toolResults === 1) {
            writeSseResponse(res, modelId, {
              tool: {
                callId: 'call_w_git_1',
                name: 'run_command',
                args: {
                  command:
                    'git add feature.txt && git -c user.name=Worker -c user.email=worker@local commit -m "feat: add feature.txt"',
                },
              },
            });
          } else if (toolResults === 2) {
            writeSseResponse(res, modelId, {
              tool: {
                callId: 'call_w_handoff_1',
                name: 'task_submit_handoff',
                args: {
                  summary: '已完成 feature.txt 写入与本地提交',
                  content: '# Handoff\nTASK-020 已创建并提交 feature.txt。',
                },
              },
            });
          } else {
            writeSseResponse(res, modelId, { text: '任务已交付并提交交接单。' });
          }
          return;
        }

        const lastReviewIdx = messages.reduce(
          (acc, m, idx) =>
            m.role === 'user' && messageText(m).includes('自动唤醒总控审查验收') ? idx : acc,
          -1,
        );
        if (lastReviewIdx >= 0) {
          const afterReview = messages.slice(lastReviewIdx + 1);
          const reviewPromptText = messageText(messages[lastReviewIdx]!);
          const taskIdMatch = /taskId=([^\s)]+)/u.exec(reviewPromptText);
          const reviewTaskId = taskIdMatch?.[1] ?? TASK_ID;
          if (!afterReview.some((m) => m.role === 'tool')) {
            chatRequestMeta.push({ model: modelId, isWorker: false, kind: 'review-tool' });
            writeSseResponse(res, modelId, {
              tool: {
                callId: 'call_coord_review_pass',
                name: 'review_submit_verdict',
                args: {
                  taskId: reviewTaskId,
                  verdict: 'PASS',
                  summary: '变更内容与验证均通过，准予合入集成分支。',
                },
              },
            });
          } else {
            chatRequestMeta.push({ model: modelId, isWorker: false, kind: 'review-final-text' });
            writeSseResponse(res, modelId, { text: '审查通过，已合入集成分支。' });
          }
          return;
        }

        const hasToolResult = messages.some((m) => m.role === 'tool');
        chatRequestMeta.push({
          model: modelId,
          isWorker: false,
          kind: hasToolResult ? 'plan-final-text' : 'plan-tool',
        });
        if (!hasToolResult) {
          writeSseResponse(res, modelId, {
            tool: {
              callId: 'call_coord_plan_1',
              name: 'board_create_tasks',
              args: {
                tasks: [
                  {
                    id: TASK_ID,
                    title: '写入 feature.txt 交付文件',
                    spec: '在 Worktree 中写入 feature.txt，内容为 built-by-task-020 并提交交接单',
                    role: 'WORKER',
                    dependsOn: [],
                    providerId: API_PROVIDER_ID,
                    model: 'deepseek-chat',
                    effort: 'high',
                    routingReason: '由直连 API 引擎负责实现与自测',
                  },
                ],
              },
            },
          });
        } else {
          writeSseResponse(res, modelId, { text: '已拆解任务卡，请批准计划。' });
        }
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve, reject) => {
      mockHttpServer.once('error', reject);
      mockHttpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const mockAddress = mockHttpServer.address();
    if (!mockAddress || typeof mockAddress === 'string') {
      throw new Error('Mock OpenAI-Compatible 服务未获得端口');
    }
    const mockBaseUrl = `http://127.0.0.1:${mockAddress.port}/v1`;

    try {
      const secretStore = new LocalSecretStore({ filePath: secretFile });
      const staticInfo = await startStaticServer(DIST_DIR);
      staticServer = staticInfo.server;
      const webOrigin = staticInfo.origin;

      server = await createSwitchboardServer({
        dbPath,
        port: 0,
        token: SERVER_TOKEN,
        memoryRootDir,
        worktreeRoot,
        cacheDir,
        secretStore,
        enablePrPolling: false,
        enableLeaderboardAutoSync: false,
        extraAllowedOrigins: [webOrigin],
        providerProber: async () => providerHealthList(),
      });
      const serverInstance = server;
      await serverInstance.leaderboardService.loadFromDisk();

      const api = async (method: string, apiPath: string, body?: unknown) => {
        const res = await fetch(`${serverInstance.baseUrl}${apiPath}`, {
          method,
          headers: {
            Authorization: `Bearer ${serverInstance.token}`,
            Origin: serverInstance.baseUrl,
            'Content-Type': 'application/json',
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        return { status: res.status, text };
      };

      browser = await chromium.launch({ executablePath, headless: true });
      context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
      page = await context.newPage();
      const pageInstance = page;

      await pageInstance.goto(
        `${webOrigin}/?serverUrl=${encodeURIComponent(serverInstance.baseUrl)}&token=${encodeURIComponent(serverInstance.token)}`,
      );
      await pageInstance.getByTestId('scope-view-settings').click();
      await pageInstance.getByTestId('api-provider-preset-deepseek').waitFor({ state: 'visible' });

      // ---------- 1. 预设 + Mock Base URL + Key 保存：DPAPI 脱敏与零明文 ----------
      await pageInstance.getByTestId('api-provider-preset-deepseek').click();
      await pageInstance.getByTestId('api-provider-form').waitFor({ state: 'visible' });
      await pageInstance.getByTestId('api-provider-name-input').fill(CHANNEL_NAME);
      await pageInstance.getByTestId('api-provider-slug-input').fill(CHANNEL_SLUG);
      await pageInstance.getByTestId('api-provider-base-url-input').fill(mockBaseUrl);
      await pageInstance.getByTestId('api-provider-key-input').fill(SECRET_KEY);

      await pageInstance.getByTestId('api-provider-save-button').click();
      await pageInstance.getByTestId('api-provider-key-hint').waitFor({ state: 'visible' });
      await waitFor(
        async () =>
          (await pageInstance.getByTestId('api-provider-key-input').inputValue()) === '' &&
          !(await pageInstance.getByTestId('api-provider-save-button').isDisabled()),
        15_000,
        '保存后密码输入框清空且保存按钮恢复可用',
      );
      const keyHintText = (await pageInstance.getByTestId('api-provider-key-hint').textContent()) ?? '';
      expect(keyHintText).toContain('已保存');
      expect(keyHintText).toContain('9999');
      expect(keyHintText).not.toContain(SECRET_KEY);
      expect(await pageInstance.getByTestId('api-provider-key-input').getAttribute('type')).toBe(
        'password',
      );

      // ---------- 2. 测试连接拉取模型 + AIHOT 排名 + 手动模型 ID + Alma 默认模型保存 ----------
      await pageInstance.getByTestId('api-provider-test-models-button').click();
      await pageInstance.getByTestId('api-provider-test-result').waitFor({ state: 'visible' });
      await waitFor(
        async () => !(await pageInstance.getByTestId('api-provider-test-models-button').isDisabled()),
        15_000,
        '测试连接完成恢复按钮可用',
      );
      await pageInstance.getByTestId('api-provider-model-row-mock-pulled-pro').waitFor({
        state: 'visible',
      });
      await pageInstance.getByTestId('api-provider-model-aihot-deepseek-chat').waitFor({
        state: 'visible',
      });
      const aihotText =
        (await pageInstance.getByTestId('api-provider-model-aihot-deepseek-chat').textContent()) ?? '';
      expect(aihotText).toContain('#3');
      expect(aihotText).toContain('88.5');
      expect(modelsAuthHeaders.length).toBeGreaterThanOrEqual(1);
      expect(modelsAuthHeaders[0]).toBe(`Bearer ${SECRET_KEY}`);

      await pageInstance.getByTestId('api-provider-manual-model-id').fill('mock-manual-v1');
      await pageInstance.getByTestId('api-provider-manual-model-name').fill('手动补充模型');
      await pageInstance.getByTestId('api-provider-manual-model-add').click();
      await pageInstance.getByTestId('api-provider-model-row-mock-manual-v1').waitFor({
        state: 'visible',
      });
      if ((await pageInstance.getByTestId('api-provider-default-model-select').getAttribute('data-value')) !== 'deepseek-chat') {
        await pageInstance.getByTestId('api-provider-default-model-select').click();
        await pageInstance
          .getByTestId('api-provider-default-model-select-option-deepseek-chat')
          .click();
      }
      await pageInstance.getByTestId('api-provider-save-button').click();
      await waitFor(async () => {
        const res = await api('GET', '/api/providers/api');
        if (res.status !== 200) return false;
        const parsed = JSON.parse(res.text) as {
          providers?: Array<{ id: string; models: Array<{ id: string }> }>;
        };
        const found = parsed.providers?.find((p) => p.id === API_PROVIDER_ID);
        return Boolean(found?.models.some((m) => m.id === 'mock-manual-v1'));
      }, 15_000, '手动模型 mock-manual-v1 已持久化到服务端');

      const listAfterSave = await api('GET', '/api/providers/api');
      expect(listAfterSave.text).not.toContain(SECRET_KEY);
      expect(listAfterSave.text).toContain('"hasApiKey":true');
      const domHasSecretAfterSave = await pageInstance.evaluate((secret) => {
        if (document.body.innerHTML.includes(secret)) return true;
        for (const el of Array.from(document.querySelectorAll('input, textarea'))) {
          const val = (el as HTMLInputElement).value ?? '';
          if (val.includes(secret)) return true;
        }
        return false;
      }, SECRET_KEY);
      expect(domHasSecretAfterSave).toBe(false);

      // DPAPI 文件、SQLite 文件均零明文；LocalSecretStore 可解密取回用于服务端调用
      expect(secretStore.storageKind).toBe('dpapi');
      expect(await secretStore.getSecret(`api-provider:${API_PROVIDER_ID}`)).toBe(SECRET_KEY);
      const secretFileRaw = await fs.readFile(secretFile, 'utf8');
      expect(secretFileRaw).not.toContain(SECRET_KEY);
      const dbFiles = (await fs.readdir(path.dirname(dbPath))).filter((f) => f.startsWith('events.sqlite'));
      for (const f of dbFiles) {
        const buf = await fs.readFile(path.join(path.dirname(dbPath), f));
        expect(buf.includes(Buffer.from(SECRET_KEY, 'utf8')), `${f} 不得包含明文 Key`).toBe(false);
      }

      await pageInstance.getByTestId('api-provider-form-close').click();
      await pageInstance.getByTestId('api-provider-form').waitFor({ state: 'detached' });

      // ---------- 3. 创建混编策略：api:* 总控 + api:* / qoderclicn 混编池 + SUPERVISED + 白名单 ----------
      await pageInstance.getByTestId('strategy-create-button').scrollIntoViewIfNeeded();
      await pageInstance.getByTestId('strategy-create-button').click();
      await pageInstance.getByTestId('strategy-editor-new').waitFor({ state: 'visible' });
      const strategyEditor = pageInstance.getByTestId('strategy-editor-new');
      expect(await strategyEditor.textContent()).toContain('单选 · 原生/双模 ACP 与直连 API 引擎可任总控');

      await pageInstance.getByTestId('strategy-field-name').fill(STRATEGY_NAME);
      await pageInstance.getByTestId('strategy-permission-select').click();
      await pageInstance.getByTestId('strategy-permission-select-option-SUPERVISED').click();

      const coordRadio = pageInstance.getByTestId(`strategy-coordinator-radio-${API_PROVIDER_ID}`);
      if (!(await coordRadio.isChecked())) await coordRadio.click();
      const poolCliCheckbox = pageInstance.getByTestId('strategy-available-checkbox-qoderclicn');
      if (!(await poolCliCheckbox.isChecked())) await poolCliCheckbox.click();
      expect(await pageInstance.getByTestId(`strategy-available-checkbox-${API_PROVIDER_ID}`).isChecked()).toBe(true);
      expect(await poolCliCheckbox.isChecked()).toBe(true);

      await pageInstance.getByTestId(`strategy-whitelist-tab-${API_PROVIDER_ID}`).click();
      await pageInstance.getByTestId(`strategy-whitelist-panel-${API_PROVIDER_ID}`).waitFor({ state: 'visible' });
      await pageInstance.getByTestId(`allowed-models-all-${API_PROVIDER_ID}`).click();
      expect(await pageInstance.getByTestId(`allowed-model-checkbox-${API_PROVIDER_ID}-deepseek-chat`).isChecked()).toBe(true);
      expect(await pageInstance.getByTestId(`strategy-whitelist-panel-${API_PROVIDER_ID}`).getByTestId('strategy-claude-pool-badge').count()).toBe(0);

      await pageInstance.getByTestId('strategy-whitelist-tab-qoderclicn').click();
      await pageInstance.getByTestId('strategy-whitelist-panel-qoderclicn').waitFor({ state: 'visible' });
      await pageInstance.getByTestId('allowed-models-all-qoderclicn').click();
      expect(await pageInstance.getByTestId(`strategy-whitelist-panel-qoderclicn`).getByTestId('strategy-claude-pool-badge').count()).toBe(0);

      await pageInstance.getByTestId('strategy-editor-save').click();
      let strategyId = '';
      await waitFor(async () => {
        const snapRes = await api('GET', '/api/snapshot');
        const snap = JSON.parse(snapRes.text) as {
          strategies?: Record<string, { id: string; name: string }>;
        };
        const found = Object.values(snap.strategies ?? {}).find((s) => s.name === STRATEGY_NAME);
        if (found) strategyId = found.id;
        return Boolean(strategyId);
      }, 15_000, '混编策略已创建');
      expect(strategyId.length).toBeGreaterThan(0);

      const snapAfterStrategy = JSON.parse((await api('GET', '/api/snapshot')).text) as {
        strategies: Record<
          string,
          {
            coordinatorProvider: string;
            availableProviders: string[];
            permissionMode: string;
            allowedModelsByProvider: Record<string, string[]>;
          }
        >;
      };
      const savedStrategy = snapAfterStrategy.strategies[strategyId]!;
      expect(savedStrategy.coordinatorProvider).toBe(API_PROVIDER_ID);
      expect(savedStrategy.availableProviders).toEqual(
        expect.arrayContaining([API_PROVIDER_ID, 'qoderclicn']),
      );
      expect(savedStrategy.permissionMode).toBe('SUPERVISED');
      expect(savedStrategy.allowedModelsByProvider[API_PROVIDER_ID]).toContain('deepseek-chat');

      // ---------- 4. PROVIDER_IN_USE 删前引用保护（内联双态 + 中文错误文案） ----------
      await pageInstance.getByTestId(`api-provider-delete-${API_PROVIDER_ID}`).scrollIntoViewIfNeeded();
      await pageInstance.getByTestId(`api-provider-delete-${API_PROVIDER_ID}`).click();
      await pageInstance.getByTestId(`api-provider-delete-confirm-${API_PROVIDER_ID}`).click();
      await pageInstance.getByTestId('api-providers-list-error').waitFor({ state: 'visible' });
      const inUseErrorText =
        (await pageInstance.getByTestId('api-providers-list-error').textContent()) ?? '';
      expect(inUseErrorText).toContain('仍被引用');
      expect(inUseErrorText).toContain(STRATEGY_NAME);
      expect(inUseErrorText).not.toContain(SECRET_KEY);
      expect(await pageInstance.getByTestId(`api-provider-item-${API_PROVIDER_ID}`).count()).toBe(1);

      // ---------- 5. 新建项目绑定混编策略 → 发起对话 → 计划待审阅 → 批准计划 ----------
      const openProjectBtn = (await pageInstance.getByTestId('sidebar-new-project').count()) > 0
        ? pageInstance.getByTestId('sidebar-new-project')
        : pageInstance.getByTestId('sidebar-empty-new-project');
      await openProjectBtn.click();
      await pageInstance.getByTestId('outer-new-project-dialog').waitFor({ state: 'visible' });
      await pageInstance.getByTestId('new-project-repo').fill(repoDir);
      await pageInstance.getByTestId('new-project-inspect-folder').click();
      await pageInstance.getByTestId('folder-status-git-ready').waitFor({ state: 'visible' });
      await pageInstance.getByTestId('new-project-name').fill('直连API混编中文项目');
      await pageInstance.getByTestId('new-project-branch').fill('main');
      await pageInstance.getByTestId('new-project-strategy-select').click();
      await pageInstance.getByTestId(`new-project-strategy-select-option-${strategyId}`).click();
      await pageInstance.getByTestId('new-project-submit').click();
      await pageInstance.getByTestId('outer-new-project-dialog').waitFor({ state: 'detached', timeout: 15_000 });

      let projectId = '';
      await waitFor(async () => {
        const snap = JSON.parse((await api('GET', '/api/snapshot')).text) as {
          projects?: Record<string, { id: string; name: string; strategyId?: string }>;
        };
        const found = Object.values(snap.projects ?? {}).find(
          (p) => p.name === '直连API混编中文项目' && p.strategyId === strategyId,
        );
        if (found) projectId = found.id;
        return Boolean(projectId);
      }, 10_000, '新建项目已绑定策略落库');

      await pageInstance.getByTestId('sidebar-new-run').click();
      await pageInstance.getByTestId('new-run-title').fill('TASK-020 直连 API 全链路验收');
      await pageInstance.getByTestId('new-run-submit').click();
      await pageInstance.getByTestId('new-run-title').waitFor({ state: 'detached', timeout: 15_000 });

      let runId = '';
      await waitFor(async () => {
        const snap = JSON.parse((await api('GET', '/api/snapshot')).text) as {
          runs?: Record<string, { id: string; projectId: string; title: string }>;
        };
        const found = Object.values(snap.runs ?? {}).find(
          (r) => r.projectId === projectId && r.title === 'TASK-020 直连 API 全链路验收',
        );
        if (found) runId = found.id;
        return Boolean(runId);
      }, 10_000, '新 Run 已创建');

      await pageInstance.getByTestId(`fleet-run-${runId}`).click();
      await pageInstance.getByTestId('coordinator-input').waitFor({ state: 'visible' });
      await pageInstance.getByTestId('coordinator-input').fill('请拆解任务并调用 board_create_tasks 创建 feature.txt 实现卡。');
      await pageInstance.getByTestId('coordinator-send').click();

      await pageInstance.getByTestId('plan-review-bar').waitFor({ state: 'visible', timeout: 45_000 });
      const planBarText = (await pageInstance.getByTestId('plan-review-bar').textContent()) ?? '';
      expect(planBarText).toContain('写入 feature.txt 交付文件');
      expect(planBarText).toContain(CHANNEL_NAME);
      expect(planBarText).not.toContain('undefined');
      const captionText = (await pageInstance.getByTestId('coordinator-caption').textContent()) ?? '';
      expect(captionText).toContain(CHANNEL_NAME);
      expect(captionText).not.toContain('undefined');

      // ---------- 6. 批准计划 → 真浏览器点击 ApprovalCard「批准本次」→ 写入/提交/handoff → PASS → 自动合入 ----------
      await pageInstance.getByTestId('plan-approve-button').click();
      const approvedViaUi = new Set<string>();
      let writeApprovalClickedInBrowser = false;
      await waitFor(
        async () => {
          const snap = JSON.parse((await api('GET', '/api/snapshot')).text) as {
            tasks?: Record<string, { id: string; status: string }>;
            runs?: Record<string, { id: string; status: string; integrationBranch?: string }>;
            approvals?: Record<string, { id: string; status: string }>;
          };
          for (const approval of Object.values(snap.approvals ?? {})) {
            if (approval.status !== 'PENDING' || approvedViaUi.has(approval.id)) continue;
            const btn = pageInstance.getByTestId(`approval-approve-${approval.id}`).first();
            if (!(await btn.isVisible().catch(() => false))) continue;
            const card = pageInstance.getByTestId(`approval-card-${approval.id}`).first();
            const cardText = (await card.textContent().catch(() => '')) ?? '';
            try {
              await btn.click({ timeout: 2000 });
              approvedViaUi.add(approval.id);
              if (/write_file|写入文件/u.test(cardText)) {
                writeApprovalClickedInBrowser = true;
              }
            } catch {
              // 审批卡状态并发刷新时忽略本次点击竞争，下轮重试
            }
          }
          return (
            snap.tasks?.[TASK_ID]?.status === 'INTEGRATED' &&
            snap.runs?.[runId]?.status === 'READY_FOR_FINAL_REVIEW'
          );
        },
        90_000,
        'api-agent Worker INTEGRATED 且 Run READY_FOR_FINAL_REVIEW',
      );

      expect(approvedViaUi.size).toBeGreaterThanOrEqual(2);
      expect(writeApprovalClickedInBrowser).toBe(true);
      expect(chatRequestMeta.some((m) => m.kind === 'plan-tool')).toBe(true);
      expect(chatRequestMeta.some((m) => m.kind === 'review-tool')).toBe(true);

      const finalSnap = JSON.parse((await api('GET', '/api/snapshot')).text) as {
        runs: Record<string, { integrationBranch?: string }>;
        tasks: Record<string, { providerId: string; model?: string; status: string }>;
      };
      const integrationBranch = finalSnap.runs[runId]!.integrationBranch!;
      expect(integrationBranch).toBeTruthy();
      expect(finalSnap.tasks[TASK_ID]?.providerId).toBe(API_PROVIDER_ID);
      const showRes = await runGit(['show', `${integrationBranch}:feature.txt`], { cwd: repoDir });
      expect(showRes.stdout.trim()).toBe('built-by-task-020');

      // ---------- 7. 刷新重连验证持久化与零明文回显 → 暗/亮双主题 1600×1000 实拍 ----------
      await pageInstance.reload();
      await pageInstance.getByTestId('scope-view-settings').click();
      await pageInstance.getByTestId(`api-provider-item-${API_PROVIDER_ID}`).waitFor({ state: 'visible' });
      await pageInstance.getByTestId(`strategy-card-${strategyId}`).waitFor({ state: 'visible' });
      await waitFor(async () => {
        const text =
          (await pageInstance.getByTestId(`api-provider-key-status-${API_PROVIDER_ID}`).textContent()) ?? '';
        return text.includes('已保存') && text.includes('9999');
      }, 10_000, '刷新后渠道 Key 状态展示脱敏提示');

      const positionForScreenshot = async () => {
        await pageInstance.evaluate(
          ({ stratTestId, apiTestId }) => {
            const stratEl = document.querySelector(`[data-testid="${stratTestId}"]`);
            const apiEl = document.querySelector(`[data-testid="${apiTestId}"]`);
            if (!(stratEl instanceof HTMLElement) || !(apiEl instanceof HTMLElement)) {
              throw new Error('截图目标卡片缺失');
            }
            if (stratEl.getAttribute('data-expanded') === 'true') {
              const toggle = stratEl.querySelector<HTMLButtonElement>('[data-testid^="strategy-toggle-"]');
              toggle?.click();
            }
            apiEl.querySelector('button')?.blur();
            let container: HTMLElement = document.documentElement;
            let cursor: HTMLElement | null = apiEl.parentElement;
            while (cursor) {
              const style = window.getComputedStyle(cursor);
              if (
                cursor.scrollHeight > cursor.clientHeight + 40 &&
                /(auto|scroll)/u.test(style.overflowY)
              ) {
                container = cursor;
                break;
              }
              cursor = cursor.parentElement;
            }
            const sRect = stratEl.getBoundingClientRect();
            const aRect = apiEl.getBoundingClientRect();
            const spanTop = Math.min(sRect.top, aRect.top);
            const spanBottom = Math.max(sRect.bottom, aRect.bottom);
            const targetScroll =
              container.scrollTop + spanTop - Math.max(12, (window.innerHeight - (spanBottom - spanTop)) / 2);
            container.scrollTop = targetScroll;
            window.scrollTo({ top: 0, left: 0 });
          },
          { stratTestId: `strategy-card-${strategyId}`, apiTestId: `api-provider-item-${API_PROVIDER_ID}` },
        );
        await pageInstance.waitForTimeout(500);
      };

      // 收起可能展开的编辑器，只保留紧凑摘要卡与渠道卡同框
      const stratCard = pageInstance.getByTestId(`strategy-card-${strategyId}`);
      if ((await stratCard.getAttribute('data-expanded')) === 'true') {
        await pageInstance.getByTestId(`strategy-toggle-${strategyId}`).click();
      }
      await pageInstance.waitForTimeout(3000);

      for (const theme of ['dark', 'light'] as const) {
        await pageInstance.getByTestId(`theme-${theme}`).click();
        await pageInstance.waitForFunction(
          (expected) => document.documentElement.dataset.theme === expected,
          theme,
        );
        await positionForScreenshot();
        const visibility = await pageInstance.evaluate(
          ({ stratTestId, apiTestId }) => {
            const s = document.querySelector(`[data-testid="${stratTestId}"]`)?.getBoundingClientRect();
            const a = document.querySelector(`[data-testid="${apiTestId}"]`)?.getBoundingClientRect();
            return { sTop: s?.top ?? -1, sBottom: s?.bottom ?? -1, aTop: a?.top ?? -1, aBottom: a?.bottom ?? -1, h: window.innerHeight };
          },
          { stratTestId: `strategy-card-${strategyId}`, apiTestId: `api-provider-item-${API_PROVIDER_ID}` },
        );
        expect(visibility.sTop, `${theme} 策略卡应在视口内`).toBeGreaterThanOrEqual(0);
        expect(visibility.sBottom, `${theme} 策略卡底部应在视口内`).toBeLessThanOrEqual(visibility.h);
        expect(visibility.aTop, `${theme} API 渠道卡应在视口内`).toBeGreaterThanOrEqual(0);
        expect(visibility.aBottom, `${theme} API 渠道卡底部应在视口内`).toBeLessThanOrEqual(visibility.h);

        const shotPath = path.join(ASSETS_DIR, `task-020-api-providers-${theme}.png`);
        await pageInstance.screenshot({ path: shotPath, type: 'png' });
        expect(readPngSize(shotPath)).toEqual({ width: 1600, height: 1000 });
      }
    } finally {
      await closeHttpServer(mockHttpServer);
    }
  }, 115_000);

  it('TASK-024 项目文件夹树 + 极简对齐对话列表：折叠/展开、左竖条选中、相对时间右缘齐平与「再显示 N 项」暗亮实拍', async () => {
    await assertFreshWebBuild();
    const executablePath = resolveBrowserExecutable();
    const baseDir = await makeTempDir('sb-task024-sidebar-e2e-中文');
    const dbPath = path.join(baseDir, 'db', 'events.sqlite');
    const memoryRootDir = path.join(baseDir, 'memory');
    const worktreeRoot = path.join(baseDir, 'wt');
    const cacheDir = path.join(baseDir, 'cache');
    const secretStore = new LocalSecretStore({
      filePath: path.join(baseDir, 'secrets', 'credentials.dpapi.json'),
    });

    const repoDirs = ['仓库A-switchboard', '仓库B-order-service', '仓库C-collab'].map((name) =>
      path.join(baseDir, name),
    );
    for (const dir of repoDirs) {
      await fs.mkdir(dir, { recursive: true });
      await runGit(['init', '-b', 'main'], { cwd: dir });
      await runGit(['config', 'user.email', 'task024@switchboard.local'], { cwd: dir });
      await runGit(['config', 'user.name', 'TASK-024 E2E'], { cwd: dir });
      await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir });
      await fs.writeFile(path.join(dir, 'README.md'), '# sidebar tree fixture\n', 'utf8');
      await runGit(['add', '.'], { cwd: dir });
      await runGit(['commit', '-m', 'chore: init fixture'], { cwd: dir });
    }

    try {
      const staticInfo = await startStaticServer(DIST_DIR);
      staticServer = staticInfo.server;
      const webOrigin = staticInfo.origin;

      server = await createSwitchboardServer({
        dbPath,
        port: 0,
        token: SERVER_TOKEN,
        memoryRootDir,
        worktreeRoot,
        cacheDir,
        secretStore,
        enablePrPolling: false,
        enableLeaderboardAutoSync: false,
        extraAllowedOrigins: [webOrigin],
        providerProber: async () => providerHealthList(),
      });
      const serverInstance = server;

      const sendCommand = async (type: string, payload: Record<string, unknown>) => {
        const res = await fetch(`${serverInstance.baseUrl}/api/commands`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${serverInstance.token}`,
            Origin: serverInstance.baseUrl,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ type, payload }),
        });
        const text = await res.text();
        expect(res.status, text).toBe(200);
        return text;
      };

      const projectDefs = [
        { id: 'p-tree-a', name: 'switchboard-demo', repoPath: repoDirs[0]!, count: 7 },
        { id: 'p-tree-b', name: 'order-service', repoPath: repoDirs[1]!, count: 2 },
        { id: 'p-tree-c', name: 'agent-workbench', repoPath: repoDirs[2]!, count: 2 },
      ];
      for (const def of projectDefs) {
        await sendCommand('project.create', {
          id: def.id,
          name: def.name,
          repoPath: def.repoPath,
          defaultBaseBranch: 'main',
          verifyCommands: [],
          availableProviders: ['agy'],
          roleBindings: {},
          syncMemoryToRepo: false,
          permissionMode: 'GRADED',
          commandWhitelist: [],
          maxReviewRejects: 2,
          maxConsecutiveErrors: 3,
          maxProcessCrashes: 2,
          silentTimeoutMinutes: 10,
          maxClarificationRounds: 3,
        });
      }

      const titlesA = [
        '历史归档：v0.1.0 开源首发收尾',
        'Worktree 隔离与并发分支锁优化',
        '补全集成测试与断线重连回归用例',
        '左栏项目文件夹树交互设计定稿',
        '任务卡状态机重构与熔断恢复',
        '订单超时自动取消与库存释放',
        '为退款服务新增幂等重试机制',
      ];
      for (let i = 0; i < titlesA.length; i += 1) {
        await sendCommand('run.create', {
          projectId: 'p-tree-a',
          title: titlesA[i],
          goal: titlesA[i],
          mode: 'single',
        });
      }
      for (const [pid, titles] of [
        ['p-tree-b', ['订单超时关闭消费者排查', '库存扣减幂等键治理']],
        ['p-tree-c', ['多 Agent 协同共享记忆热镜像', '桌面端托盘与窗口状态持久化']],
      ] as const) {
        for (const title of titles) {
          await sendCommand('run.create', {
            projectId: pid,
            title,
            goal: title,
            mode: 'single',
          });
        }
      }

      browser = await chromium.launch({ executablePath, headless: true });
      context = await browser.newContext({
        viewport: { width: 1600, height: 1000 },
        colorScheme: 'dark',
        locale: 'zh-CN',
      });
      page = await context.newPage();
      const pageInstance = page;
      await pageInstance.goto(
        `${webOrigin}/?serverUrl=${encodeURIComponent(serverInstance.baseUrl)}&token=${encodeURIComponent(SERVER_TOKEN)}`,
        { waitUntil: 'domcontentloaded' },
      );
      await pageInstance.getByTestId('sidebar-project-tree').waitFor({ state: 'visible' });
      await pageInstance.getByTestId('fleet-project-p-tree-c').waitFor({ state: 'visible' });
      await waitFor(
        async () =>
          (await pageInstance.locator('[data-testid^="fleet-project-"]').count()) === 3,
        15_000,
        '三个未归档项目全部渲染为项目树行',
      );

      expect(await pageInstance.getByTestId('sidebar-project-all').count()).toBe(0);
      expect(await pageInstance.locator('[data-testid^="fleet-group-"]').count()).toBe(0);

      // 折叠项目 B（点击文件夹行），再选中项目 A 的一条对话（不在 B 内，B 保持折叠）
      await pageInstance.getByTestId('fleet-project-p-tree-b').click();
      await pageInstance.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="fleet-project-p-tree-b"]')
            ?.getAttribute('data-expanded') === 'false',
      );

      const sectionA = pageInstance.getByTestId('project-section-p-tree-a');
      await pageInstance.getByTestId('project-show-more-p-tree-a').waitFor({ state: 'visible' });

      // 初始自动选中的老对话若在第 6 条之后，会自动展开保证可见；改选前 5 条内的对话后恢复默认 5 条折叠
      const firstRunInA = sectionA.locator('[data-testid^="fleet-run-"]').nth(1);
      const firstRunId = await firstRunInA.getAttribute('data-testid');
      await firstRunInA.click();
      await pageInstance.getByTestId('coordinator-input').waitFor({ state: 'visible' });
      await pageInstance.waitForFunction(
        (testId) => document.querySelector(`[data-testid="${testId}"]`)?.getAttribute('data-selected') === 'true',
        firstRunId,
      );
      await pageInstance.waitForFunction(() => {
        const section = document.querySelector('[data-testid="project-section-p-tree-a"]');
        const runs = section?.querySelectorAll('[data-testid^="fleet-run-"]') ?? [];
        const btn = document.querySelector('[data-testid="project-show-more-p-tree-a"]');
        return runs.length === 5 && Boolean(btn?.textContent?.includes('再显示 2 项'));
      });

      // 项目菜单 Hover 浮现与打开/关闭回归
      await pageInstance.getByTestId('project-menu-button-p-tree-c').click();
      await pageInstance.getByTestId('project-action-menu-p-tree-c').waitFor({ state: 'visible' });
      await pageInstance.keyboard.press('Escape');
      await pageInstance.waitForFunction(() => !document.querySelector('[data-testid="project-action-menu-p-tree-c"]'));

      // 将鼠标移离侧栏并清除焦点，保证截图呈现默认相对时间（非 Hover ··· 态）
      const resetSidebarPointerState = async () => {
        await pageInstance.mouse.move(1200, 700);
        await pageInstance.evaluate(() => {
          (document.activeElement as HTMLElement | null)?.blur();
        });
        await pageInstance.waitForTimeout(250);
        await waitFor(
          async () => {
            const openMenus = await pageInstance.locator('[role="menu"]').count();
            const toasts = await pageInstance.locator('[role="status"]').count();
            return openMenus === 0 && toasts === 0;
          },
          10_000,
          '菜单与 Toast 均已关闭',
        );
      };

      for (const theme of ['dark', 'light'] as const) {
        await pageInstance.evaluate((t) => {
          (document.querySelector(`[data-testid="theme-${t}"]`) as HTMLButtonElement | null)?.click();
        }, theme);
        await pageInstance.waitForFunction(
          (expected) => document.documentElement.dataset.theme === expected,
          theme,
        );
        await resetSidebarPointerState();

        // 校验全部相对时间与菜单按钮右边缘绝对对齐
        const alignment = await pageInstance.evaluate(() => {
          const times = Array.from(
            document.querySelectorAll('[data-testid^="run-relative-time-"]'),
          ).map((el) => el.getBoundingClientRect().right);
          const buttons = Array.from(
            document.querySelectorAll('[data-testid^="run-menu-button-"]'),
          )
            .filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0;
            })
            .map((el) => el.getBoundingClientRect().right);
          const selectedRow = document.querySelector('[data-testid^="fleet-run-"][data-selected="true"]');
          return {
            timeMin: Math.min(...times),
            timeMax: Math.max(...times),
            btnMin: Math.min(...buttons),
            btnMax: Math.max(...buttons),
            selectedVisible: Boolean(selectedRow),
          };
        });
        expect(alignment.selectedVisible).toBe(true);
        expect(alignment.timeMax - alignment.timeMin).toBeLessThanOrEqual(1);
        expect(alignment.btnMax - alignment.btnMin).toBeLessThanOrEqual(1);
        expect(Math.abs(alignment.timeMax - alignment.btnMax)).toBeLessThanOrEqual(1);

        const shotPath = path.join(ASSETS_DIR, `task-024-sidebar-${theme}.png`);
        await pageInstance.screenshot({ path: shotPath, type: 'png' });
        expect(readPngSize(shotPath), `${theme} 项目树实拍必须为 1600×1000`).toEqual({
          width: 1600,
          height: 1000,
        });
      }
    } finally {
      // 模块级实例交由 afterEach 统一优雅关闭
    }
  }, 90_000);

  it('TASK-025 桌面端自动更新 UI：左下温和更新卡片 + 设置页常驻版本与更新卡片 + 项目行全宽对齐暗亮实拍', async () => {
    await assertFreshWebBuild();
    const executablePath = resolveBrowserExecutable();
    const baseDir = await makeTempDir('sb-task025-updater-e2e-中文');
    const dbPath = path.join(baseDir, 'db', 'events.sqlite');
    const memoryRootDir = path.join(baseDir, 'memory');
    const worktreeRoot = path.join(baseDir, 'wt');
    const cacheDir = path.join(baseDir, 'cache');
    const secretStore = new LocalSecretStore({
      filePath: path.join(baseDir, 'secrets', 'credentials.dpapi.json'),
    });

    const repoDirs = ['仓库A-switchboard', '仓库B-order-service'].map((name) =>
      path.join(baseDir, name),
    );
    for (const dir of repoDirs) {
      await fs.mkdir(dir, { recursive: true });
      await runGit(['init', '-b', 'main'], { cwd: dir });
      await runGit(['config', 'user.email', 'task025@switchboard.local'], { cwd: dir });
      await runGit(['config', 'user.name', 'TASK-025 E2E'], { cwd: dir });
      await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir });
      await fs.writeFile(path.join(dir, 'README.md'), '# updater e2e fixture\n', 'utf8');
      await runGit(['add', '.'], { cwd: dir });
      await runGit(['commit', '-m', 'chore: init fixture'], { cwd: dir });
    }

    try {
      const staticInfo = await startStaticServer(DIST_DIR);
      staticServer = staticInfo.server;
      const webOrigin = staticInfo.origin;

      server = await createSwitchboardServer({
        dbPath,
        port: 0,
        token: SERVER_TOKEN,
        memoryRootDir,
        worktreeRoot,
        cacheDir,
        secretStore,
        enablePrPolling: false,
        enableLeaderboardAutoSync: false,
        extraAllowedOrigins: [webOrigin],
        providerProber: async () => providerHealthList(),
      });
      const serverInstance = server;

      const sendCommand = async (type: string, payload: Record<string, unknown>) => {
        const res = await fetch(`${serverInstance.baseUrl}/api/commands`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${serverInstance.token}`,
            Origin: serverInstance.baseUrl,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ type, payload }),
        });
        const text = await res.text();
        expect(res.status, text).toBe(200);
        return text;
      };

      const projectDefs = [
        { id: 'p-upd-a', name: 'switchboard-demo', repoPath: repoDirs[0]! },
        { id: 'p-upd-b', name: 'order-service', repoPath: repoDirs[1]! },
      ];
      for (const def of projectDefs) {
        await sendCommand('project.create', {
          id: def.id,
          name: def.name,
          repoPath: def.repoPath,
          defaultBaseBranch: 'main',
          verifyCommands: [],
          availableProviders: ['agy'],
          roleBindings: {},
          syncMemoryToRepo: false,
          permissionMode: 'GRADED',
          commandWhitelist: [],
          maxReviewRejects: 2,
          maxConsecutiveErrors: 3,
          maxProcessCrashes: 2,
          silentTimeoutMinutes: 10,
          maxClarificationRounds: 3,
        });
      }

      for (const [pid, titles] of [
        ['p-upd-a', ['左侧栏项目行全宽高亮对齐微调', 'Electron 零依赖自动更新闭环']],
        ['p-upd-b', ['订单超时自动取消与库存释放']],
      ] as const) {
        for (const title of titles) {
          await sendCommand('run.create', {
            projectId: pid,
            title,
            goal: title,
            mode: 'single',
          });
        }
      }

      browser = await chromium.launch({ executablePath, headless: true });
      context = await browser.newContext({
        viewport: { width: 1600, height: 1000 },
        colorScheme: 'dark',
        locale: 'zh-CN',
      });
      page = await context.newPage();
      const pageInstance = page;

      await pageInstance.addInitScript(
        ({ serverUrl, token }) => {
          const listeners = new Set<(state: Record<string, unknown>) => void>();
          let updateState: Record<string, unknown> = {
            status: 'available',
            currentVersion: '0.1.1',
            installKind: 'nsis',
            autoCheckEnabled: true,
            latestVersion: '0.1.2',
            releaseUrl: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2',
            releaseNotes: '新增零依赖一键自动更新与 SHA-256 强制校验',
            assetName: 'Switchboard.Setup.0.1.2.exe',
            assetSizeBytes: 129 * 1024 * 1024,
            checkedAt: new Date().toISOString(),
          };
          const emit = (next: Record<string, unknown>) => {
            updateState = { ...next };
            for (const fn of listeners) fn({ ...updateState });
          };
          (window as unknown as { switchboardDesktop?: unknown }).switchboardDesktop = {
            isDesktop: true,
            platform: 'win32',
            getConnection: async () => ({ serverUrl, token }),
            pickFolder: async () => ({ cancelled: true }),
            openExternal: async () => true,
            getAppInfo: async () => ({
              version: '0.1.1',
              platform: 'win32',
              serverPort: Number(new URL(serverUrl).port || '4310'),
              isPackaged: true,
            }),
            windowControls: {
              minimize: async () => undefined,
              toggleMaximize: async () => false,
              close: async () => undefined,
              isMaximized: async () => false,
              onMaximizedChange: () => () => undefined,
            },
            updater: {
              getState: async () => ({ ...updateState }),
              check: async () => {
                emit({ ...updateState, checkedAt: new Date().toISOString() });
                return { ...updateState };
              },
              download: async () => {
                emit({
                  ...updateState,
                  status: 'downloading',
                  percent: 45,
                  downloadedBytes: 58 * 1024 * 1024,
                });
                return { ...updateState };
              },
              cancelDownload: async () => {
                emit({
                  ...updateState,
                  status: 'available',
                  percent: undefined,
                  downloadedBytes: undefined,
                });
                return { ...updateState };
              },
              installAndRestart: async () => ({ ok: true }),
              skipVersion: async (version: string) => {
                emit({
                  ...updateState,
                  skippedVersion: version || undefined,
                  status: version ? 'idle' : 'available',
                });
                return { ...updateState };
              },
              setAutoCheck: async (enabled: boolean) => {
                emit({ ...updateState, autoCheckEnabled: Boolean(enabled) });
                return { ...updateState };
              },
              onStateChange: (fn: (state: Record<string, unknown>) => void) => {
                listeners.add(fn);
                return () => listeners.delete(fn);
              },
            },
          };
        },
        { serverUrl: serverInstance.baseUrl, token: SERVER_TOKEN },
      );

      await pageInstance.goto(webOrigin, { waitUntil: 'domcontentloaded' });
      await pageInstance.getByTestId('sidebar-project-tree').waitFor({ state: 'visible' });
      await pageInstance.getByTestId('desktop-update-card').waitFor({ state: 'visible' });
      await pageInstance.getByTestId('fleet-project-p-upd-a').waitFor({ state: 'visible' });

      // 选中项目 A 下的第一条对话，确保项目 A 高亮且无断层
      const firstRun = pageInstance
        .getByTestId('project-section-p-upd-a')
        .locator('[data-testid^="fleet-run-"]')
        .first();
      await firstRun.click();
      await pageInstance.getByTestId('coordinator-input').waitFor({ state: 'visible' });

      // 验证项目行外层高亮容器右缘与下方对话行按钮右缘 100% 全宽齐平
      const fullWidthAlignment = await pageInstance.evaluate(() => {
        const projBtn = document.querySelector('[data-testid="fleet-project-p-upd-a"]');
        const projRow = projBtn?.parentElement;
        const runBtn = document.querySelector(
          '[data-testid="project-section-p-upd-a"] [data-testid^="fleet-run-"]',
        );
        const projRight = projRow?.getBoundingClientRect().right ?? -1;
        const runRight = runBtn?.getBoundingClientRect().right ?? -2;
        return { projRight, runRight, diff: Math.abs(projRight - runRight) };
      });
      expect(fullWidthAlignment.projRight).toBeGreaterThan(0);
      expect(fullWidthAlignment.diff).toBeLessThanOrEqual(1);

      const resetPointer = async () => {
        await pageInstance.mouse.move(1200, 700);
        await pageInstance.evaluate(() => {
          (document.activeElement as HTMLElement | null)?.blur();
        });
        await pageInstance.waitForTimeout(250);
      };

      for (const theme of ['dark', 'light'] as const) {
        await pageInstance.evaluate((t) => {
          (document.querySelector(`[data-testid="theme-${t}"]`) as HTMLButtonElement | null)?.click();
        }, theme);
        await pageInstance.waitForFunction(
          (expected) => document.documentElement.dataset.theme === expected,
          theme,
        );
        await resetPointer();

        const cardText = (await pageInstance.getByTestId('desktop-update-card').textContent()) ?? '';
        expect(cardText).toContain('发现新版本 v0.1.2');
        expect(cardText).toContain('立即更新');

        const shotPath = path.join(ASSETS_DIR, `task-025-update-card-${theme}.png`);
        await pageInstance.screenshot({ path: shotPath, type: 'png' });
        expect(readPngSize(shotPath), `${theme} 更新卡片实拍必须为 1600×1000`).toEqual({
          width: 1600,
          height: 1000,
        });
      }

      // 交互回归：立即更新 → 下载进度态 → 取消 → 设置页常驻卡片可见
      await pageInstance.getByTestId('update-now-button').click();
      await pageInstance.waitForFunction(() => {
        const text = document.querySelector('[data-testid="desktop-update-card"]')?.textContent ?? '';
        return text.includes('正在下载更新') && text.includes('45%');
      });
      await pageInstance.getByTestId('update-cancel-button').click();
      await pageInstance.getByTestId('update-now-button').waitFor({ state: 'visible' });

      await pageInstance.getByTestId('scope-view-settings').click();
      const settingsCard = pageInstance.getByTestId('settings-app-update-card');
      await settingsCard.waitFor({ state: 'visible' });
      const settingsText = (await settingsCard.textContent()) ?? '';
      expect(settingsText).toContain('v0.1.1');
      expect(settingsText).toContain('Windows 安装版');
      expect(settingsText).toContain('发现新版本 v0.1.2');

      const autoToggle = pageInstance.getByTestId('settings-auto-check-toggle');
      expect(await autoToggle.getAttribute('aria-checked')).toBe('true');
      await autoToggle.click();
      await pageInstance.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="settings-auto-check-toggle"]')
            ?.getAttribute('aria-checked') === 'false',
      );
      await pageInstance.getByTestId('settings-check-update-button').click();
    } finally {
      // 模块级实例交由 afterEach 统一优雅关闭
    }
  }, 90_000);
});
