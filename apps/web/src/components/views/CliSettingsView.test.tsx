// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { CliSettingsView } from '@/components/views/CliSettingsView';
import { PROVIDER_IDS } from '@/lib/labels';
import type {
  CustomAcpProvider,
  IntegrationStatus,
  ProviderCatalogEntry,
  ProviderInstallJob,
  ProviderInstallSpec,
} from '@switchboard/contracts';
import {
  makeExtendedProviderCatalog,
  makeLeaderboard,
  makeProject,
  makeProviderCatalog,
  makeRuntimeState,
  makeSnapshot,
  makeStrategy,
  renderWithWorkspace,
  TEST_TIME,
} from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => cleanup());

function makeRuntime(
  overrides: Partial<Record<string, unknown>> = {},
  catalogItems: ProviderCatalogEntry[] = makeProviderCatalog(),
) {
  const getProviderCatalog = vi.fn(async () => ({
    ok: true,
    providers: catalogItems,
  }));
  const getCodingLeaderboard = vi.fn(async () => ({
    ok: true,
    leaderboard: makeLeaderboard(),
  }));
  const syncCodingLeaderboard = vi.fn(async () => ({
    ok: true,
    synced: true,
    leaderboard: makeLeaderboard(),
  }));
  const getHealth = vi.fn(async () => ({
    ok: true,
    status: 'ok',
    version: '0.1.0',
    bindHost: '127.0.0.1',
    uptimeMs: 12000,
    latestSeq: 3,
  }));
  return {
    runtime: {
      getProviderCatalog,
      getCodingLeaderboard,
      syncCodingLeaderboard,
      getHealth,
      listApiProviders: vi.fn(async () => ({ ok: true, presets: [], providers: [] })),
      stop: vi.fn(),
      start: vi.fn(),
      ...overrides,
    } as unknown as SwitchboardClientRuntime,
    getProviderCatalog,
    getCodingLeaderboard,
    syncCodingLeaderboard,
  };
}

describe('CliSettingsView 模型目录与 AIHOT 编程榜', () => {
  it('渲染本机 CLI 模型目录卡片与 AIHOT 编程榜对照表，支持本机已匹配筛选与立即同步', async () => {
    const user = userEvent.setup();
    const { runtime, getProviderCatalog, syncCodingLeaderboard } = makeRuntime();
    const notify = vi.fn();
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      notify,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3 })),
    });

    await waitFor(() => expect(getProviderCatalog).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('provider-card-agy')).toBeTruthy());

    // 瘦身后标题与首屏两块核心内容；高级配置默认收起
    expect(screen.getByTestId('cli-settings-view').textContent).toContain('引擎与模型');
    expect(screen.getByTestId('cli-settings-view').textContent).toContain(
      '管理本机已安装的 AI 编程工具、模型清单与性能排行参考',
    );
    expect(screen.getByTestId('cli-settings-view').textContent).not.toContain('界面规范');
    const advancedToggle = screen.getByTestId('settings-advanced-toggle');
    expect(advancedToggle.textContent).toContain(
      '高级配置：外部集成（GitHub / Linear）与服务连接',
    );
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('settings-integrations-section')).toBeNull();
    expect(screen.queryByTestId('settings-reconnect')).toBeNull();
    await user.click(advancedToggle);
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('settings-integrations-section')).toBeTruthy();
    expect(screen.getByTestId('settings-reconnect')).toBeTruthy();
    await user.click(advancedToggle);
    expect(screen.queryByTestId('settings-integrations-section')).toBeNull();

    // 首屏默认全部折叠：11 家内置引擎概览卡齐全，不渲染任何详情与 TRAE 巨型引导卡
    expect(PROVIDER_IDS).toHaveLength(11);
    for (const pid of PROVIDER_IDS) {
      expect(screen.getByTestId(`provider-card-${pid}`)).toBeTruthy();
      expect(screen.queryByTestId(`provider-card-details-${pid}`)).toBeNull();
      expect(screen.getByTestId(`provider-card-toggle-${pid}`).getAttribute('aria-expanded')).toBe('false');
    }
    expect(screen.queryByTestId('trae-bridge-guide-card')).toBeNull();

    const agyCard = screen.getByTestId('provider-card-agy');
    expect(agyCard.textContent).toContain('Antigravity CLI');
    expect(agyCard.textContent).toContain('可用');
    expect(screen.getByTestId('provider-model-count-agy').textContent).toBe('4 个模型');
    expect(screen.getByTestId('provider-capability-agy').textContent).toBe('总控 / 执行');

    // 点击展开 agy，仅 agy 展开详情，其余卡片仍折叠
    await user.click(screen.getByTestId('provider-card-toggle-agy'));
    expect(screen.getByTestId('provider-card-toggle-agy').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('provider-card-details-agy')).toBeTruthy();
    expect(screen.queryByTestId('provider-card-details-qoderclicn')).toBeNull();
    expect(screen.getByTestId('provider-probe-source-agy').textContent).toBe('原生 ACP');
    expect(agyCard.textContent).toContain('Gemini Neon（gemini-4-neon）');
    expect(agyCard.textContent).toContain('低思考 / 中思考 / 高思考 / 超高思考');
    expect(agyCard.textContent).toContain('默认思考');
    expect(agyCard.textContent).toContain('高思考');

    // 再次点击收起 agy
    await user.click(screen.getByTestId('provider-card-toggle-agy'));
    expect(screen.queryByTestId('provider-card-details-agy')).toBeNull();

    const qoderCard = screen.getByTestId('provider-card-qoderclicn');
    expect(qoderCard.textContent).toContain('Qoder CN CLI');
    expect(screen.getByTestId('provider-model-count-qoderclicn').textContent).toBe('3 个模型');

    const acpGroup = screen.getByTestId('provider-group-acp');
    expect(acpGroup.textContent).toContain('CLI 编程引擎（原生 ACP / 双模无头）');
    expect(acpGroup.textContent).toContain('可用 4 / 共 10 个');
    expect(within(acpGroup).getByTestId('provider-card-agy')).toBeTruthy();
    expect(within(acpGroup).getByTestId('provider-card-qoderclicn')).toBeTruthy();
    expect(within(acpGroup).getByTestId('provider-card-qodercli')).toBeTruthy();
    expect(within(acpGroup).getByTestId('provider-card-workbuddy')).toBeTruthy();
    expect(within(acpGroup).getByTestId('provider-card-doubao')).toBeTruthy();
    expect(within(acpGroup).queryByTestId('provider-card-trae')).toBeNull();
    // 可用引擎排在同组前列：第一个卡片应为可用引擎 agy
    expect(within(acpGroup).getAllByTestId(/^provider-card-/)[0]?.getAttribute('data-testid')).toBe('provider-card-agy');

    const workbuddyCard = screen.getByTestId('provider-card-workbuddy');
    expect(workbuddyCard.textContent).toContain('WorkBuddy / CodeBuddy');
    expect(workbuddyCard.textContent).not.toContain('2.192.0');
    expect(workbuddyCard.textContent).toContain('总控 / 执行');
    expect(workbuddyCard.textContent).toContain('原生 ACP');
    expect(screen.getByTestId('provider-model-count-workbuddy').textContent).toBe('20 个模型');
    expect(screen.queryByTestId('provider-credit-summary-workbuddy')).toBeNull();
    await user.click(screen.getByTestId('provider-card-toggle-workbuddy'));
    expect(workbuddyCard.textContent).toContain('2.192.0');
    expect(screen.getByTestId('provider-credit-summary-workbuddy').textContent).toBe(
      '含 1 个 0x 免费模型 · Credit 范围 0.00x ~ 0.29x',
    );
    await user.click(screen.getByTestId('provider-card-toggle-workbuddy'));
    expect(screen.queryByTestId('provider-credit-summary-workbuddy')).toBeNull();

    const doubaoCard = screen.getByTestId('provider-card-doubao');
    expect(doubaoCard.textContent).toContain('豆包 CLI');
    expect(doubaoCard.textContent).not.toContain('doubao 2.42.1');
    expect(screen.getByTestId('provider-model-count-doubao').textContent).toBe('21 个模型');
    expect(screen.queryByTestId('provider-doubao-bridge-note')).toBeNull();
    await user.click(screen.getByTestId('provider-card-toggle-doubao'));
    expect(doubaoCard.textContent).toContain('doubao 2.42.1');
    expect(screen.getByTestId('provider-doubao-bridge-note').textContent).toContain(
      '通过内置 switchboard-mcp-bridge（stdio）自动挂载协作总线',
    );
    await user.click(screen.getByTestId('provider-card-toggle-doubao'));
    expect(screen.queryByTestId('provider-doubao-bridge-note')).toBeNull();

    const bridgeGroup = screen.getByTestId('provider-group-bridge');
    expect(bridgeGroup.textContent).toContain('客户端桥接引擎（合规执行，不可任总控）');
    const traeCard = within(bridgeGroup).getByTestId('provider-card-trae');
    expect(traeCard.textContent).toContain('TRAE 桌面端桥接');
    expect(traeCard.textContent).toContain('客户端桥接');
    expect(traeCard.textContent).toContain('仅执行');
    expect(screen.getByTestId('provider-model-count-trae').textContent).toBe('1 个模型');
    expect(screen.queryByTestId('provider-probe-source-trae')).toBeNull();

    await user.click(screen.getByTestId('provider-card-toggle-trae'));
    expect(screen.getByTestId('provider-card-details-trae')).toBeTruthy();
    expect(screen.getByTestId('provider-probe-source-trae').textContent).toBe('客户端桥接');

    const guide = screen.getByTestId('trae-bridge-guide-card');
    expect(guide.textContent).toContain('TRAE 桌面端合规接入引导');
    expect(guide.textContent).toContain('不绕过付费墙');
    expect(guide.textContent).toContain('不读取或篡改用户全局 TRAE 配置文件');
    expect(guide.textContent).toContain('项目可用引擎池');
    expect(guide.textContent).toContain('task_submit_handoff');
    const template = screen.getByTestId('trae-bridge-guide-template');
    expect(template.textContent).toContain('SWITCHBOARD_MCP_TOKEN');
    expect(template.textContent).toContain(
      '<派发 TRAE 任务后在任务桥接卡片获取会话级令牌>',
    );
    expect(template.textContent).not.toMatch(/(?:Bearer\s+)?[A-Za-z0-9_-]{24,}/u);

    const leaderboard = screen.getByTestId('leaderboard-section');
    expect(leaderboard.textContent).toContain('AIHOT 编程大模型排行榜（总控派单性能参考）');
    expect(screen.getByTestId('leaderboard-status-badge').textContent).toBe('已同步');
    expect(screen.getByTestId('leaderboard-updated-at').textContent).toBe(
      '2026-12-27 20:05（北京时间）',
    );
    expect(screen.getByTestId('leaderboard-total-count').textContent).toContain('共 8 个模型');
    expect(screen.getByTestId('leaderboard-matched-count').textContent).toContain(
      '本机已匹配 7 个',
    );

    // 默认筛选「仅看本机已匹配模型」：不显示未匹配的 Step 5（#31）
    const table = screen.getByTestId('leaderboard-table');
    expect(within(table).getByTestId('leaderboard-row-3').textContent).toContain('HY4');
    expect(within(table).getByTestId('leaderboard-row-3').textContent).toContain('workbuddy');
    expect(within(table).getByTestId('leaderboard-row-3').textContent).toContain('0.29x');
    expect(within(table).getByTestId('leaderboard-row-12').textContent).toContain('Doubao Seed');
    expect(within(table).getByTestId('leaderboard-row-12').textContent).toContain('doubao');
    expect(within(table).getByTestId('leaderboard-row-12').textContent).toContain('0.00x');
    expect(within(table).getByTestId('leaderboard-row-6').textContent).toContain('Gemini 4 Neon');
    expect(within(table).getByTestId('leaderboard-row-6').textContent).toContain('75.3');
    expect(within(table).getByTestId('leaderboard-row-6').textContent).toContain('agy');
    expect(within(table).getByTestId('leaderboard-row-6').textContent).toContain('Gemini Neon');
    expect(within(table).getByTestId('leaderboard-row-19').textContent).toContain('qoder-cn');
    expect(within(table).getByTestId('leaderboard-row-19').textContent).toContain('0.10x');
    expect(within(table).queryByTestId('leaderboard-row-31')).toBeNull();

    // 切到「全部 Top 30」显示未匹配模型
    await user.click(screen.getByTestId('leaderboard-filter-all'));
    await waitFor(() => expect(within(table).getByTestId('leaderboard-row-31')).toBeTruthy());
    expect(within(table).getByTestId('leaderboard-row-31').textContent).toContain('Step 5');

    // 立即同步榜单调用 syncCodingLeaderboard 并弹 Toast
    await user.click(screen.getByTestId('leaderboard-sync-button'));
    await waitFor(() => expect(syncCodingLeaderboard).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('success', 'AIHOT 编程榜已同步'));

    // 重新探测传 refresh: true
    await user.click(screen.getByTestId('settings-refresh'));
    await waitFor(() => expect(getProviderCatalog).toHaveBeenCalledWith({ refresh: true }));
  });

  it('复制 TRAE 示例模板走剪贴板并弹出 Toast，模板严格使用占位符', async () => {
    const user = userEvent.setup();
    const { runtime } = makeRuntime();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const notify = vi.fn();
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      notify,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3 })),
    });

    await waitFor(() => expect(screen.getByTestId('provider-card-toggle-trae')).toBeTruthy());
    expect(screen.queryByTestId('trae-bridge-guide-card')).toBeNull();
    await user.click(screen.getByTestId('provider-card-toggle-trae'));
    await waitFor(() => expect(screen.getByTestId('trae-bridge-guide-card')).toBeTruthy());
    await user.click(screen.getByTestId('trae-guide-copy-template'));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toContain('SWITCHBOARD_MCP_TOKEN');
    expect(copied).toContain('<派发 TRAE 任务后在任务桥接卡片获取会话级令牌>');
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith('success', '已复制 TRAE MCP 示例模板'),
    );
  });

  it('claude/codex headless 双模提示、展开全部切换、自定义 ACP 卡片与停用徽标联动', async () => {
    const user = userEvent.setup();
    const custom: CustomAcpProvider = {
      id: 'custom-acp:my-agent',
      name: '我的 ACP 代理',
      command: 'my-agent.exe',
      args: ['--acp'],
      enabled: true,
      createdAt: TEST_TIME,
      updatedAt: TEST_TIME,
    };
    const disabledCustom: CustomAcpProvider = {
      ...custom,
      id: 'custom-acp:off-agent',
      name: '停用的代理',
      enabled: false,
    };
    const catalog = makeExtendedProviderCatalog();
    const { runtime } = makeRuntime({}, catalog);
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      state: makeRuntimeState(
        makeSnapshot({
          latestSeq: 3,
          customAcpProviders: { [custom.id]: custom, [disabledCustom.id]: disabledCustom },
        }),
      ),
    });

    await waitFor(() => expect(screen.getByTestId('provider-card-claude')).toBeTruthy());
    expect(screen.getByTestId('provider-capability-claude').textContent).toBe('仅执行');
    expect(screen.getByTestId('provider-capability-codex').textContent).toBe('仅执行');
    expect(screen.queryByTestId('provider-dual-mode-note-claude')).toBeNull();

    await user.click(screen.getByTestId('provider-card-toggle-claude'));
    expect(screen.getByTestId('provider-dual-mode-note-claude').textContent).toContain(
      '当前检测到原版 CLI，已支持作为执行 Worker 开箱运行（会话级安全 MCP 注入，不篡改全局配置）；如需担任总控，可安装对应 ACP 适配器自动升格为双向 ACP',
    );
    expect(screen.getByTestId('provider-dual-mode-note-claude').textContent).toBeTruthy();
    await user.click(screen.getByTestId('provider-card-toggle-codex'));
    expect(screen.getByTestId('provider-dual-mode-note-codex')).toBeTruthy();

    // 自定义 ACP 出现在 acp 分组与自定义管理区，停用项展示「已停用」
    const acpGroup = screen.getByTestId('provider-group-acp');
    const customCard = within(acpGroup).getByTestId('provider-card-custom-acp:my-agent');
    expect(customCard.textContent).toContain('我的 ACP 代理');
    expect(within(customCard).getByTestId('provider-capability-custom-acp:my-agent').textContent).toBe('总控 / 执行');
    expect(screen.getByTestId('provider-card-custom-acp:off-agent').textContent).toContain('已停用');
    expect(screen.getByTestId('custom-acp-card').textContent).toContain('我的 ACP 代理');
    expect(screen.getByTestId('custom-acp-card').textContent).toContain('停用的代理');

    // 展开全部 / 全部收起
    await user.click(screen.getByTestId('provider-expand-all-toggle'));
    for (const pid of [...PROVIDER_IDS, custom.id, disabledCustom.id]) {
      expect(screen.getByTestId(`provider-card-details-${pid}`)).toBeTruthy();
    }
    expect(screen.getByTestId('provider-expand-all-toggle').textContent).toBe('全部收起');
    await user.click(screen.getByTestId('provider-expand-all-toggle'));
    for (const pid of [...PROVIDER_IDS, custom.id, disabledCustom.id]) {
      expect(screen.queryByTestId(`provider-card-details-${pid}`)).toBeNull();
    }
  });

  it('同步失败时回退缓存并脱敏错误文案，不暴露底层 API URL 或 User-Agent', async () => {
    const user = userEvent.setup();
    const { runtime } = makeRuntime({
      syncCodingLeaderboard: vi.fn(async () => ({
        ok: true,
        synced: false,
        leaderboard: { ...makeLeaderboard(), stale: true },
        error: 'HTTP 429 from https://aihot.news/leaderboard/category/coding.md (User-Agent: aihot-api/2.0.0)',
        rateLimitedUntil: TEST_TIME,
      })),
    });
    const notify = vi.fn();
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      notify,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3 })),
    });

    await waitFor(() => expect(screen.getByTestId('leaderboard-sync-button')).toBeTruthy());
    await user.click(screen.getByTestId('leaderboard-sync-button'));
    await waitFor(() => expect(screen.getByTestId('leaderboard-sync-error')).toBeTruthy());

    expect(screen.getByTestId('leaderboard-status-badge').textContent).toBe('缓存回退');
    const errorText = screen.getByTestId('leaderboard-sync-error').textContent ?? '';
    expect(errorText).toContain('上游限流');
    expect(errorText).not.toContain('https://');
    expect(errorText).not.toContain('User-Agent');
    expect(errorText).not.toContain('aihot-api');
    expect(notify).toHaveBeenCalledWith('error', expect.stringContaining('同步榜单失败'));
    const bodyText = document.body.textContent ?? '';
    expect(bodyText).not.toContain('https://aihot.news');
    expect(bodyText).not.toContain('User-Agent');
  });
});

function makeIntegrationStatus(
  linearOverrides: Partial<IntegrationStatus['linear']> = {},
  githubOverrides: Partial<IntegrationStatus['github']> = {},
): IntegrationStatus {
  return {
    github: {
      available: true,
      executablePath: 'C:/Program Files/GitHub CLI/gh.exe',
      authenticated: true,
      account: 'Grey1ng',
      version: 'gh version 2.98.0',
      checkedAt: TEST_TIME,
      ...githubOverrides,
    },
    linear: {
      configured: true,
      storageKind: 'dpapi',
      maskedKeyHint: 'lin_...4321',
      viewerName: 'Grey1ng',
      viewerEmail: 'grey@acme.dev',
      teams: [{ id: 't-eng', key: 'ENG', name: 'Engineering' }],
      ...linearOverrides,
    },
  };
}

describe('CliSettingsView 外部集成与 DPAPI 凭据卡片', () => {
  it('展示 GitHub gh 与 Linear 加密状态；密码框保存后立即清空且不泄露明文；支持连通测试、清除与项目绑定', async () => {
    const user = userEvent.setup();
    const getIntegrationStatus = vi.fn(async () => ({
      ok: true,
      status: makeIntegrationStatus(),
    }));
    const configureLinear = vi.fn(
      async (input: { apiKey?: string; clear?: boolean; test?: boolean }) => {
        if (input.clear) {
          return {
            ok: true,
            status: makeIntegrationStatus({ configured: false, maskedKeyHint: undefined }),
          };
        }
        return {
          ok: true,
          status: makeIntegrationStatus({
            configured: true,
            storageKind: 'dpapi',
            maskedKeyHint: 'lin_...4321',
            viewerName: 'Grey1ng',
            viewerEmail: 'grey@acme.dev',
            teams: [{ id: 't-eng', key: 'ENG', name: 'Engineering' }],
          }),
        };
      },
    );
    const testLinearConnection = vi.fn(async () => ({
      ok: true,
      viewer: { id: 'u-1', name: 'Grey1ng', email: 'grey@acme.dev' },
      teams: [
        { id: 't-eng', key: 'ENG', name: 'Engineering' },
        { id: 't-ops', key: 'OPS', name: 'Operations' },
      ],
    }));
    const updateProjectIntegrations = vi.fn(async () => ({
      ok: true,
      project: makeProject({
        id: 'p1',
        githubRepo: 'acme/new-repo',
        linearTeamId: 't-eng',
        autoWritebackLinear: false,
      }),
    }));
    const { runtime } = makeRuntime({
      getIntegrationStatus,
      configureLinear,
      testLinearConnection,
      updateProjectIntegrations,
    });
    const notify = vi.fn();
    const project = makeProject({ id: 'p1', githubRepo: 'acme/demo', linearTeamId: 't-eng', autoWritebackLinear: true });
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      notify,
      selectedProjectId: 'p1',
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3, projects: { p1: project } })),
    });

    await user.click(screen.getByTestId('settings-advanced-toggle'));
    await waitFor(() => expect(getIntegrationStatus).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId('settings-github-card').textContent).toContain('已登录'),
    );
    expect(screen.getByTestId('settings-github-card').textContent).toContain('Grey1ng');
    expect(screen.getByTestId('settings-github-card').textContent).toContain('gh version 2.98.0');
    const linearCard = screen.getByTestId('settings-linear-card');
    expect(linearCard.textContent).toContain('已加密配置');
    expect(linearCard.textContent).toContain('lin_...4321');
    expect(linearCard.textContent).toContain('Windows DPAPI');

    const keyInput = screen.getByTestId('linear-api-key-input') as HTMLInputElement;
    expect(keyInput.type).toBe('password');
    const plaintext = 'lin_api_plaintext_should_never_linger_1234567890';
    await user.type(keyInput, plaintext);
    expect(keyInput.value).toBe(plaintext);
    await user.click(screen.getByTestId('linear-save-button'));
    await waitFor(() =>
      expect(configureLinear).toHaveBeenCalledWith({ apiKey: plaintext, test: true }),
    );
    await waitFor(() => expect(keyInput.value).toBe(''));
    await waitFor(() =>
      expect(screen.getByTestId('linear-message').textContent).toContain('Windows DPAPI 加密保存并测试连通'),
    );
    // 保存后整个页面（含 Toast）绝不残留明文 Key
    expect(document.body.textContent ?? '').not.toContain(plaintext);

    await user.click(screen.getByTestId('linear-test-button'));
    await waitFor(() => expect(testLinearConnection).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId('linear-message').textContent).toContain('可见团队 2 个'),
    );
    expect(linearCard.textContent).toContain('ENG · Engineering');
    expect(linearCard.textContent).toContain('OPS · Operations');

    // 项目集成绑定
    const projectCard = screen.getByTestId('settings-project-integrations-card');
    expect(projectCard.textContent).toContain(project.name);
    const repoInput = screen.getByTestId('project-github-repo-input') as HTMLInputElement;
    expect(repoInput.value).toBe('acme/demo');
    await user.clear(repoInput);
    await user.type(repoInput, 'acme/new-repo');
    const teamSelect = screen.getByTestId('project-linear-team-select');
    expect(teamSelect.getAttribute('role')).toBe('combobox');
    expect(teamSelect.getAttribute('data-value')).toBe('t-eng');
    await user.click(teamSelect);
    await user.click(screen.getByTestId('project-linear-team-select-option-t-eng'));
    expect(teamSelect.getAttribute('data-value')).toBe('t-eng');
    const writebackToggle = screen.getByTestId('project-auto-writeback-toggle');
    expect(writebackToggle.getAttribute('aria-checked')).toBe('true');
    await user.click(writebackToggle);
    expect(writebackToggle.getAttribute('aria-checked')).toBe('false');
    await user.click(screen.getByTestId('project-integrations-save'));
    await waitFor(() =>
      expect(updateProjectIntegrations).toHaveBeenCalledWith('p1', {
        githubRepo: 'acme/new-repo',
        linearTeamId: 't-eng',
        autoWritebackLinear: false,
      }),
    );
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith('success', '项目集成绑定已保存'),
    );

    // 清除凭据走内联二次确认
    await user.click(screen.getByTestId('linear-clear-button'));
    expect(screen.getByTestId('linear-clear-confirm').textContent).toContain('确认清除');
    await user.click(screen.getByTestId('linear-clear-confirm-button'));
    await waitFor(() => expect(configureLinear).toHaveBeenCalledWith({ clear: true }));
    await waitFor(() =>
      expect(screen.getByTestId('settings-linear-card').textContent).toContain('未配置'),
    );
    expect(notify).toHaveBeenCalledWith('success', '已清除 Linear 凭据');
  });

  it('未注入集成 API 时优雅降级不崩溃，保存失败给出中文错误提示', async () => {
    const user = userEvent.setup();
    const { runtime } = makeRuntime();
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3 })),
    });
    expect(screen.queryByTestId('settings-integrations-section')).toBeNull();
    await user.click(screen.getByTestId('settings-advanced-toggle'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-integrations-section')).toBeTruthy(),
    );
    expect(screen.getByTestId('settings-github-card').textContent).toContain('尚未探测');
    expect(screen.getByTestId('settings-project-integrations-card').textContent).toContain(
      '未选择项目',
    );
    cleanup();

    const failing = makeRuntime({
      getIntegrationStatus: vi.fn(async () => ({
        ok: true,
        status: makeIntegrationStatus({}, { available: false, authenticated: false }),
      })),
      configureLinear: vi.fn(async () => {
        throw new Error('DPAPI 加密失败：当前用户上下文不可用');
      }),
    });
    const notify = vi.fn();
    renderWithWorkspace(<CliSettingsView />, {
      runtime: failing.runtime,
      notify,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3 })),
    });
    await user.click(screen.getByTestId('settings-advanced-toggle'));
    await waitFor(() =>
      expect(screen.getByTestId('settings-github-card').textContent).toContain('未安装'),
    );
    await user.type(screen.getByTestId('linear-api-key-input'), 'lin_fail_key_123456');
    await user.click(screen.getByTestId('linear-save-button'));
    await waitFor(() =>
      expect(screen.getByTestId('linear-error').textContent).toContain('DPAPI 加密失败'),
    );
    expect(notify).toHaveBeenCalledWith('error', expect.stringContaining('保存 Linear 凭据失败'));
  });
});

describe('CliSettingsView 模型协作策略入口与草稿保活返回条', () => {
  it('顶部挂载模型协作策略管理区且位于引擎目录之前', async () => {
    const { runtime } = makeRuntime();
    const s1 = makeStrategy({ id: 's1' });
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3, strategies: { s1: s1 } })),
    });
    await waitFor(() => expect(screen.getByTestId('provider-card-agy')).toBeTruthy());
    const section = screen.getByTestId('collaboration-strategy-section');
    expect(section.textContent).toContain('模型协作策略');
    expect(screen.getByTestId('strategy-card-s1')).toBeTruthy();
    const pos = section.compareDocumentPosition(screen.getByTestId('provider-group-acp'));
    expect(Boolean(pos & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it('newProjectDraft.returnToNewProject 为真时展示草稿返回提示条，支持一键返回与关闭提示', async () => {
    const user = userEvent.setup();
    const { runtime } = makeRuntime();
    const returnToNewProjectFromSettings = vi.fn();
    const setNewProjectDraft = vi.fn();
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3 })),
      newProjectDraft: {
        repoPath: 'E:/work/draft-repo',
        name: '我的草稿项目',
        baseBranch: 'main',
        strategyId: 's1',
        returnToNewProject: true,
      },
      returnToNewProjectFromSettings,
      setNewProjectDraft,
    });

    const banner = screen.getByTestId('settings-return-new-project-banner');
    expect(banner.textContent).toContain('已保留「新建项目」草稿（我的草稿项目）');
    await user.click(screen.getByTestId('settings-return-new-project-button'));
    expect(returnToNewProjectFromSettings).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('settings-dismiss-draft-banner'));
    expect(setNewProjectDraft).toHaveBeenCalledWith(
      expect.objectContaining({ name: '我的草稿项目', returnToNewProject: false }),
    );
  });
});

describe('TASK-018C 设置页一键安装、ACP 升格与等高概览', () => {
  function makeInstallSpecs(): ProviderInstallSpec[] {
    const npmPkgs: Record<string, string[]> = {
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
    return PROVIDER_IDS.map((id) => {
      if (id === 'agy' || id === 'trae') {
        return {
          providerId: id,
          method: 'manual',
          packages: [],
          commandPreview: '官网下载安装',
          downloadUrl: id === 'trae' ? 'https://www.trae.cn/' : 'https://antigravity.google/',
          note: `${id} 需前往官网手动下载安装`,
        };
      }
      const pkgs = npmPkgs[id] ?? [];
      return {
        providerId: id,
        method: 'npm',
        packages: pkgs,
        commandPreview: `npm install -g ${pkgs.join(' ')}`,
        note: '官方 npm 白名单安装',
      };
    });
  }

  function makeMissingCatalog(): ProviderCatalogEntry[] {
    const base = makeExtendedProviderCatalog().map((entry) =>
      ['qodercli', 'claude', 'codex', 'opencode', 'gemini', 'dsh'].includes(entry.providerId)
        ? {
            ...entry,
            available: false,
            models: [],
            version: undefined,
            executablePath: undefined,
            probeSource: 'unavailable' as const,
          }
        : entry,
    );
    const agy = base.find((e) => e.providerId === 'agy')!;
    Object.assign(agy, { available: false, models: [], version: undefined, probeSource: 'unavailable' as const });
    const trae = base.find((e) => e.providerId === 'trae');
    const traeEntry: ProviderCatalogEntry = trae ?? {
      providerId: 'trae',
      available: false,
      acpSupported: false,
      probeSource: 'unavailable',
      runtimeKind: 'client-bridge',
      supportsCoordinator: false,
      models: [],
      supportedEfforts: [],
      probedAt: TEST_TIME,
    };
    traeEntry.available = false;
    return [...base.filter((e) => e.providerId !== 'trae'), traeEntry];
  }

  function makeJob(
    partial: Partial<ProviderInstallJob> & Pick<ProviderInstallJob, 'id' | 'providerId' | 'status'>,
  ): ProviderInstallJob {
    return {
      variant: 'default',
      packages: ['@qoder-ai/qodercli'],
      commandPreview: 'npm install -g @qoder-ai/qodercli',
      logs: '',
      startedAt: TEST_TIME,
      ...partial,
    };
  }

  it('未找到 npm 引擎卡显示一键安装按钮，agy/trae 不显示假按钮而在详情给官方外链，折叠行不再展示版本号', async () => {
    const user = userEvent.setup();
    const catalog = makeMissingCatalog();
    const getProviderInstallSpecs = vi.fn(async () => ({ ok: true, specs: makeInstallSpecs() }));
    const { runtime } = makeRuntime({ getProviderInstallSpecs }, catalog);
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3 })),
    });

    await waitFor(() => expect(getProviderInstallSpecs).toHaveBeenCalledTimes(1));
    for (const pid of ['qodercli', 'claude', 'codex', 'opencode', 'gemini', 'dsh']) {
      await waitFor(() => expect(screen.getByTestId(`provider-install-button-${pid}`)).toBeTruthy());
    }
    expect(screen.queryByTestId('provider-install-button-agy')).toBeNull();
    expect(screen.queryByTestId('provider-install-button-trae')).toBeNull();
    expect(screen.queryByTestId('provider-install-button-qoderclicn')).toBeNull();
    expect(screen.getByTestId('provider-model-count-claude').textContent).toBe('');

    // 可用卡折叠次行不展示版本号，版本号仍在展开详情中
    expect(screen.getByTestId('provider-card-qoderclicn').textContent).not.toContain('1.2.6');
    await user.click(screen.getByTestId('provider-card-toggle-qoderclicn'));
    expect(screen.getByTestId('provider-card-details-qoderclicn').textContent).toContain('1.2.6');

    await user.click(screen.getByTestId('provider-card-toggle-trae'));
    const traeLink = screen.getByTestId('provider-manual-install-note-trae').querySelector('a')!;
    expect(traeLink.getAttribute('href')).toBe('https://www.trae.cn/');
    expect(traeLink.getAttribute('target')).toBe('_blank');
    expect(traeLink.getAttribute('rel')).toContain('noopener');

    await user.click(screen.getByTestId('provider-card-toggle-agy'));
    const agyLink = screen.getByTestId('provider-manual-install-note-agy').querySelector('a')!;
    expect(agyLink.getAttribute('href')).toContain('antigravity.google');
  });

  it('点击一键安装后轮询实时日志，成功后自动刷新目录并弹出成功 Toast', async () => {
    const user = userEvent.setup();
    const catalog = makeMissingCatalog();
    const runningJob = makeJob({ id: 'job-qodercli-1', providerId: 'qodercli', status: 'running', logs: '开始下载…' });
    const doneJob = makeJob({
      id: 'job-qodercli-1',
      providerId: 'qodercli',
      status: 'succeeded',
      logs: 'added 1 package in 2s',
      exitCode: 0,
      completedAt: TEST_TIME,
    });
    const startProviderInstall = vi.fn(async () => ({ ok: true, job: runningJob }));
    const getProviderInstallJob = vi.fn(async () => ({ ok: true, job: doneJob }));
    const cancelProviderInstall = vi.fn();
    const { runtime, getProviderCatalog } = makeRuntime(
      {
        getProviderInstallSpecs: async () => ({ ok: true, specs: makeInstallSpecs() }),
        startProviderInstall,
        getProviderInstallJob,
        cancelProviderInstall,
      },
      catalog,
    );
    const notify = vi.fn();
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      notify,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3 })),
    });

    await screen.findByTestId('provider-install-button-qodercli');
    await user.click(screen.getByTestId('provider-install-button-qodercli'));

    await waitFor(() =>
      expect(screen.getByTestId('provider-install-logs-qodercli').textContent).toContain('added 1 package'),
    );
    expect(startProviderInstall).toHaveBeenCalledWith('qodercli', 'default');
    expect(getProviderInstallJob).toHaveBeenCalledWith('job-qodercli-1');
    expect(screen.getByTestId('provider-install-panel-qodercli').textContent).toContain('安装完成');
    expect(getProviderCatalog).toHaveBeenCalledWith({ refresh: true });
    expect(notify).toHaveBeenCalledWith(
      'success',
      '安装完成并已重新探测；如需账号登录可在终端运行对应命令完成授权',
    );

    await user.click(screen.getByTestId('provider-install-close-qodercli'));
    expect(screen.queryByTestId('provider-install-panel-qodercli')).toBeNull();
  });

  it('安装失败展示错误日志与重试，点击取消调用 cancelProviderInstall', async () => {
    const user = userEvent.setup();
    const catalog = makeMissingCatalog();
    const job1 = makeJob({ id: 'job-gemini-1', providerId: 'gemini', status: 'running' });
    const failed1 = makeJob({
      id: 'job-gemini-1',
      providerId: 'gemini',
      status: 'failed',
      logs: 'npm ERR! network timeout',
      exitCode: 1,
      error: 'npm 安装失败（退出码 1）',
      completedAt: TEST_TIME,
    });
    const job2 = makeJob({ id: 'job-gemini-2', providerId: 'gemini', status: 'running', logs: '重试中…' });
    const cancelResult = makeJob({
      id: 'job-gemini-2',
      providerId: 'gemini',
      status: 'cancelled',
      logs: '已取消',
      completedAt: TEST_TIME,
    });
    const startProviderInstall = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, job: job1 })
      .mockResolvedValueOnce({ ok: true, job: job2 });
    const getProviderInstallJob = vi.fn(async (id: string) => ({
      ok: true,
      job: id === 'job-gemini-1' ? failed1 : job2,
    }));
    const cancelProviderInstall = vi.fn(async () => ({ ok: true, job: cancelResult }));
    const { runtime } = makeRuntime(
      {
        getProviderInstallSpecs: async () => ({ ok: true, specs: makeInstallSpecs() }),
        startProviderInstall,
        getProviderInstallJob,
        cancelProviderInstall,
      },
      catalog,
    );
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3 })),
    });

    await screen.findByTestId('provider-install-button-gemini');
    await user.click(screen.getByTestId('provider-install-button-gemini'));

    await waitFor(() =>
      expect(screen.getByTestId('provider-install-panel-gemini').textContent).toContain('安装失败'),
    );
    expect(screen.getByTestId('provider-install-logs-gemini').textContent).toContain('npm ERR! network timeout');

    await user.click(screen.getByTestId('provider-install-retry-gemini'));
    await waitFor(() =>
      expect(screen.getByTestId('provider-install-panel-gemini').textContent).toContain('正在安装'),
    );
    expect(startProviderInstall).toHaveBeenCalledTimes(2);

    await user.click(screen.getByTestId('provider-install-cancel-gemini'));
    await waitFor(() => expect(cancelProviderInstall).toHaveBeenCalledWith('job-gemini-2'));
    await waitFor(() =>
      expect(screen.getByTestId('provider-install-panel-gemini').textContent).toContain('已取消'),
    );
  });

  it('原版 claude headless 展开详情提供一键安装 ACP 适配器并传 acp_only', async () => {
    const user = userEvent.setup();
    const catalog = makeExtendedProviderCatalog();
    const job = makeJob({
      id: 'job-claude-acp',
      providerId: 'claude',
      variant: 'acp_only',
      status: 'succeeded',
      logs: 'acp installed',
      exitCode: 0,
    });
    const startProviderInstall = vi.fn(async () => ({ ok: true, job }));
    const { runtime } = makeRuntime(
      {
        getProviderInstallSpecs: async () => ({ ok: true, specs: makeInstallSpecs() }),
        startProviderInstall,
        getProviderInstallJob: async () => ({ ok: true, job }),
      },
      catalog,
    );
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      state: makeRuntimeState(makeSnapshot({ latestSeq: 3 })),
    });

    await screen.findByTestId('provider-card-toggle-claude');
    await user.click(screen.getByTestId('provider-card-toggle-claude'));
    await user.click(screen.getByTestId('provider-upgrade-acp-claude'));
    await waitFor(() =>
      expect(startProviderInstall).toHaveBeenCalledWith('claude', 'acp_only'),
    );
  });

  it('挂载「模型 API 提供商」分节，api:* 不重复进入本机 CLI 引擎卡且可作为策略总控候选', async () => {
    const user = userEvent.setup();
    const apiChannel = {
      id: 'api:ds-main' as const,
      name: 'DeepSeek 直连',
      vendor: 'deepseek' as const,
      baseUrl: 'https://api.deepseek.com/v1',
      enabled: true,
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', enabled: true }],
      defaultModel: 'deepseek-chat',
      createdAt: TEST_TIME,
      updatedAt: TEST_TIME,
    };
    const apiCatalogEntry: ProviderCatalogEntry = {
      providerId: 'api:ds-main',
      displayName: 'DeepSeek 直连',
      available: true,
      acpSupported: false,
      probeSource: 'cli_fallback',
      runtimeKind: 'api-agent',
      supportsCoordinator: true,
      defaultModel: 'deepseek-chat',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat', locked: false, recommendedDefaultAllowed: true },
      ],
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      probedAt: TEST_TIME,
    };
    const catalog = [...makeExtendedProviderCatalog(), apiCatalogEntry];
    const { runtime } = makeRuntime(
      {
        listApiProviders: vi.fn(async () => ({
          ok: true,
          presets: [],
          providers: [{ ...apiChannel, hasApiKey: true, apiKeyHint: 'sk-e...9999' }],
        })),
      },
      catalog,
    );
    renderWithWorkspace(<CliSettingsView />, {
      runtime,
      state: makeRuntimeState(makeSnapshot({ apiProviders: { 'api:ds-main': apiChannel } })),
    });

    const apiSection = await screen.findByTestId('api-providers-section');
    const strategySection = screen.getByTestId('collaboration-strategy-section');
    const acpGroup = screen.getByTestId('provider-group-acp');
    expect(strategySection.compareDocumentPosition(apiSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(apiSection.compareDocumentPosition(acpGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await screen.findByTestId('provider-card-agy');
    expect(screen.queryByTestId('provider-card-api:ds-main')).toBeNull();
    expect(within(acpGroup).queryByTestId('provider-card-api:ds-main')).toBeNull();
    expect(acpGroup.textContent).not.toContain('DeepSeek 直连');
    expect(screen.getByTestId('provider-expand-all-toggle').textContent).toBe('展开全部');
    await user.click(screen.getByTestId('provider-expand-all-toggle'));
    expect(screen.getByTestId('provider-expand-all-toggle').textContent).toBe('全部收起');
    expect(screen.queryByTestId('provider-card-details-api:ds-main')).toBeNull();
    await user.click(screen.getByTestId('provider-expand-all-toggle'));
    expect(screen.getByTestId('provider-expand-all-toggle').textContent).toBe('展开全部');

    await user.click(screen.getByTestId('strategy-create-button'));
    const radio = await screen.findByTestId('strategy-coordinator-radio-api:ds-main');
    expect((radio as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByTestId('strategy-available-option-api:ds-main').textContent).toContain('直连 API');
  });
});
