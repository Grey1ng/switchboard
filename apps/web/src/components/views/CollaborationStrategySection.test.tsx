// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ClientCommand, CustomAcpProvider, ProviderCatalogEntry } from '@switchboard/contracts';
import {
  makeExtendedProviderCatalog,
  makeProject,
  makeProviderCatalog,
  makeRuntimeState,
  makeSnapshot,
  makeStrategy,
  renderWithWorkspace,
  TEST_TIME,
} from '@/test-utils';
import { CollaborationStrategySection } from '@/components/views/CollaborationStrategySection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function commandSpy() {
  const commands: ClientCommand[] = [];
  const sendCommand = vi.fn(async (command: ClientCommand) => {
    commands.push(command);
    return { ok: true as const, events: [] };
  });
  return { commands, sendCommand };
}

describe('CollaborationStrategySection 模型协作策略管理', () => {
  it('摘要卡排序展示默认策略、关联项目（含已归档）计数，并正确处理删除保护、内联确认删除、设默认与复制', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm');
    const def = makeStrategy({ id: 's-def', name: '默认策略', isDefault: true });
    const used = makeStrategy({
      id: 's-used',
      name: '绑定中的策略',
      isDefault: false,
      createdAt: '2026-12-28T01:00:00.000Z',
    });
    const spare = makeStrategy({
      id: 's-spare',
      name: '空闲策略',
      isDefault: false,
      createdAt: '2026-12-28T02:00:00.000Z',
    });
    const snapshot = makeSnapshot({
      strategies: { [used.id]: used, [spare.id]: spare, [def.id]: def },
      projects: {
        p1: makeProject({ id: 'p1', name: '活跃项目', strategyId: used.id }),
        p2: makeProject({
          id: 'p2',
          name: '归档项目',
          strategyId: used.id,
          archivedAt: '2026-12-29T01:00:00.000Z',
        }),
      },
    });
    const { commands, sendCommand } = commandSpy();
    renderWithWorkspace(<CollaborationStrategySection catalog={makeProviderCatalog()} />, {
      state: makeRuntimeState(snapshot),
      sendCommand,
    });

    const cards = screen.getAllByTestId(/^strategy-card-/);
    expect(cards[0]?.getAttribute('data-testid')).toBe('strategy-card-s-def');
    expect(cards).toHaveLength(3);

    const usedCard = screen.getByTestId('strategy-card-s-used');
    expect(usedCard.textContent).toContain('关联 2 个项目');
    expect(usedCard.textContent).toContain('含 1 个已归档');
    const usedDelete = within(usedCard).getByTestId('strategy-delete-s-used');
    expect((usedDelete as HTMLButtonElement).disabled).toBe(true);
    expect(usedDelete.getAttribute('title')).toContain('2 个项目');

    await user.click(within(screen.getByTestId('strategy-card-s-spare')).getByTestId('strategy-delete-s-spare'));
    expect(screen.getByTestId('strategy-delete-confirm-s-spare')).toBeTruthy();
    await user.click(screen.getByTestId('strategy-delete-confirm-button-s-spare'));
    await waitFor(() =>
      expect(commands).toContainEqual({
        type: 'strategy.delete',
        payload: { strategyId: 's-spare' },
      }),
    );
    expect(confirmSpy).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('strategy-set-default-s-spare'));
    await waitFor(() =>
      expect(commands).toContainEqual({
        type: 'strategy.setDefault',
        payload: { strategyId: 's-spare' },
      }),
    );

    await user.click(screen.getByTestId('strategy-duplicate-s-used'));
    await waitFor(() => expect(commands.some((c) => c.type === 'strategy.create')).toBe(true));
    const createCmd = commands.find((c) => c.type === 'strategy.create');
    expect(createCmd?.payload).toMatchObject({
      name: '绑定中的策略 副本',
      coordinatorProvider: 'agy',
    });
    expect((createCmd?.payload as { isDefault?: boolean }).isDefault).toBeUndefined();
  });

  it('仅剩 1 条策略时禁止删除并给出说明', () => {
    const only = makeStrategy({ id: 's-only' });
    renderWithWorkspace(<CollaborationStrategySection catalog={makeProviderCatalog()} />, {
      state: makeRuntimeState(makeSnapshot({ strategies: { [only.id]: only } })),
    });
    const btn = screen.getByTestId('strategy-delete-s-only') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('title')).toContain('最后一条');
  });

  it('展开编辑器：总控为 10 个非桥接内置候选（排除 TRAE）、横向 Tab 每次只渲染 1 个引擎白名单、TRAE 免白名单且不写入 trae 键、清空模型与强度传 null', async () => {
    const user = userEvent.setup();
    const existing = makeStrategy({
      id: 's-edit',
      coordinatorProvider: 'agy',
      coordinatorModel: 'gemini-4-neon',
      coordinatorEffort: 'high',
      availableProviders: ['agy', 'qoderclicn'],
      allowedModelsByProvider: { agy: ['gemini-4-neon'], qoderclicn: ['auto'] },
    });
    const snapshot = makeSnapshot({
      strategies: { [existing.id]: existing },
      projects: { p1: makeProject({ id: 'p1', strategyId: existing.id }) },
    });
    const { commands, sendCommand } = commandSpy();
    renderWithWorkspace(<CollaborationStrategySection catalog={makeProviderCatalog()} />, {
      state: makeRuntimeState(snapshot),
      sendCommand,
    });

    await user.click(screen.getByTestId('strategy-toggle-s-edit'));
    const editor = screen.getByTestId('strategy-editor-s-edit');
    const coordGrid = within(editor).getByTestId('strategy-coordinator-grid');
    expect(within(coordGrid).getAllByRole('radio')).toHaveLength(10);
    expect(within(coordGrid).queryByTestId('strategy-coordinator-radio-trae')).toBeNull();

    expect(within(editor).getByTestId('strategy-sync-hint-s-edit').textContent).toBe(
      '保存后将同步生效于 1 个关联项目',
    );

    // 默认只渲染激活 Tab（agy）的模型，不渲染 qoderclicn 模型
    expect(within(editor).getByTestId('strategy-whitelist-panel-agy')).toBeTruthy();
    expect(within(editor).queryByTestId('strategy-whitelist-panel-qoderclicn')).toBeNull();
    expect(within(editor).queryByTestId('allowed-model-qoderclicn-auto')).toBeNull();

    await user.click(within(editor).getByTestId('strategy-whitelist-tab-qoderclicn'));
    expect(within(editor).getByTestId('strategy-whitelist-panel-qoderclicn')).toBeTruthy();
    expect(within(editor).queryByTestId('strategy-whitelist-panel-agy')).toBeNull();
    expect(within(editor).getByTestId('allowed-model-qoderclicn-auto')).toBeTruthy();

    // 勾选 trae 并切换 Tab：显示提示且不渲染模型芯片
    await user.click(within(editor).getByTestId('strategy-available-checkbox-trae'));
    await user.click(within(editor).getByTestId('strategy-whitelist-tab-trae'));
    expect(within(editor).getByTestId('trae-whitelist-note').textContent).toContain(
      'TRAE 桌面端由客户端界面自主选模，不参与 CLI 模型白名单过滤',
    );
    expect(within(editor).queryByTestId('strategy-whitelist-panel-trae')).toBeNull();

    // 切换总控到 qoderclicn：自动并入 availableProviders（已含）并回落默认模型 kmodel / xhigh
    await user.click(within(editor).getByTestId('strategy-coordinator-radio-qoderclicn'));
    expect(
      within(editor).getByTestId('strategy-coordinator-model-select').getAttribute('data-value'),
    ).toBe('kmodel');
    expect(
      within(editor).getByTestId('strategy-coordinator-effort-select').getAttribute('data-value'),
    ).toBe('xhigh');

    // 清空总控模型与强度 -> strategy.update 传 null
    await user.click(within(editor).getByTestId('strategy-coordinator-model-select'));
    await user.click(screen.getByTestId('strategy-coordinator-model-select-option-'));
    await user.click(within(editor).getByTestId('strategy-coordinator-effort-select'));
    await user.click(screen.getByTestId('strategy-coordinator-effort-select-option-'));

    await user.click(within(editor).getByTestId('strategy-editor-save'));
    await waitFor(() => expect(commands).toHaveLength(1));
    const payload = commands[0]!.payload as Record<string, unknown>;
    expect(commands[0]!.type).toBe('strategy.update');
    expect(payload).toMatchObject({
      strategyId: 's-edit',
      coordinatorProvider: 'qoderclicn',
      coordinatorModel: null,
      coordinatorEffort: null,
    });
    const whitelist = payload.allowedModelsByProvider as Record<string, string[]>;
    expect(whitelist).not.toHaveProperty('trae');
    expect(whitelist.qoderclicn).toEqual(['auto']);
  });

  it('至少保留 1 个可用 CLI 且总控不可被取消勾选；新建策略走 strategy.create 并在成功后收起', async () => {
    const user = userEvent.setup();
    const def = makeStrategy({
      id: 's-def',
      availableProviders: ['agy'],
      allowedModelsByProvider: { agy: ['gemini-4-neon'] },
    });
    const { commands, sendCommand } = commandSpy();
    renderWithWorkspace(<CollaborationStrategySection catalog={makeProviderCatalog()} />, {
      state: makeRuntimeState(makeSnapshot({ strategies: { [def.id]: def } })),
      sendCommand,
    });

    await user.click(screen.getByTestId('strategy-create-button'));
    const editor = screen.getByTestId('strategy-editor-new');
    await user.type(within(editor).getByTestId('strategy-field-name'), '我的高效策略');

    // 取消勾选非总控引擎直至只剩总控
    const poolBox = within(editor).getByTestId('strategy-available-providers');
    const initiallyChecked = Array.from(
      poolBox.querySelectorAll('input[type="checkbox"]:checked'),
    ) as HTMLInputElement[];
    for (const box of initiallyChecked) {
      const testId = box.getAttribute('data-testid') ?? '';
      const pid = testId.replace('strategy-available-checkbox-', '');
      if (pid === 'agy') continue;
      await user.click(box);
    }
    const remaining = within(editor).getByTestId('strategy-available-providers');
    expect(remaining.textContent).toContain('Antigravity');

    // 尝试取消最后 1 项（或总控）会显示错误
    const checkedBoxes = Array.from(
      remaining.querySelectorAll('input[type="checkbox"]:checked'),
    ) as HTMLInputElement[];
    for (const box of checkedBoxes) await user.click(box);
    expect(within(editor).getByTestId('strategy-editor-new-error')).toBeTruthy();

    await user.click(within(editor).getByTestId('strategy-editor-save'));
    await waitFor(() => expect(commands.some((c) => c.type === 'strategy.create')).toBe(true));
    const createCmd = commands.find((c) => c.type === 'strategy.create')!;
    expect((createCmd.payload as { name: string }).name).toBe('我的高效策略');
    expect((createCmd.payload as { availableProviders: string[] }).availableProviders.length).toBeGreaterThanOrEqual(1);
    await waitFor(() => expect(screen.queryByTestId('strategy-editor-new')).toBeNull());
  });

  it('settingsFocusStrategyId 命中时自动展开目标卡片、定位并清理聚焦 ID', async () => {
    const target = makeStrategy({ id: 's-focus', name: '跳转目标策略', isDefault: false });
    const other = makeStrategy({
      id: 's-other',
      name: '其他策略',
      isDefault: true,
      createdAt: '2026-12-27T00:00:00.000Z',
    });
    const clearFocus = vi.fn();
    const scrollSpy = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    try {
      renderWithWorkspace(
        <CollaborationStrategySection catalog={makeProviderCatalog()} />,
        {
          state: makeRuntimeState(
            makeSnapshot({ strategies: { [other.id]: other, [target.id]: target } }),
          ),
          settingsFocusStrategyId: target.id,
          clearSettingsFocusStrategyId: clearFocus,
        },
      );

      await waitFor(() => expect(clearFocus).toHaveBeenCalled());
      expect(screen.getByTestId('strategy-card-s-focus').getAttribute('data-expanded')).toBe('true');
      expect(screen.getByTestId('strategy-editor-s-focus')).toBeTruthy();
      expect(scrollSpy).toHaveBeenCalled();
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('纳管 11 家内置与自定义 ACP（显示用户名称、排除未启用项），headless claude 不可任总控但可入池并保留回显温和提示', async () => {
    const user = userEvent.setup();
    const customAcp: CustomAcpProvider = {
      id: 'custom-acp:my-agent',
      name: '我的 ACP 代理',
      command: 'my-agent.exe',
      args: ['--acp'],
      enabled: true,
      createdAt: TEST_TIME,
      updatedAt: TEST_TIME,
    };
    const disabledCustom: CustomAcpProvider = {
      ...customAcp,
      id: 'custom-acp:off-agent',
      name: '已停用的代理',
      enabled: false,
    };
    const catalog: ProviderCatalogEntry[] = [
      ...makeExtendedProviderCatalog(),
      {
        providerId: customAcp.id,
        displayName: customAcp.name,
        available: true,
        executablePath: customAcp.command,
        acpSupported: true,
        probeSource: 'acp',
        runtimeKind: 'acp-cli',
        supportsCoordinator: true,
        models: [{ id: 'custom-model-1', name: 'Custom Model 1', locked: false, recommendedDefaultAllowed: true }],
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        probedAt: TEST_TIME,
      },
    ];
    const existing = makeStrategy({
      id: 's-dual',
      coordinatorProvider: 'claude',
      coordinatorModel: 'claude-sonnet-4-6',
      coordinatorEffort: 'high',
      availableProviders: ['agy', 'claude', customAcp.id as CustomAcpProvider['id']],
      allowedModelsByProvider: {
        claude: ['claude-sonnet-4-6'],
        [customAcp.id]: ['custom-model-1'],
      },
    });
    const { commands, sendCommand } = commandSpy();
    renderWithWorkspace(<CollaborationStrategySection catalog={catalog} />, {
      state: makeRuntimeState(
        makeSnapshot({
          strategies: { [existing.id]: existing },
          customAcpProviders: { [customAcp.id]: customAcp, [disabledCustom.id]: disabledCustom },
        }),
      ),
      sendCommand,
    });

    await user.click(screen.getByTestId('strategy-toggle-s-dual'));
    const editor = screen.getByTestId('strategy-editor-s-dual');
    const coordGrid = within(editor).getByTestId('strategy-coordinator-grid');

    // 内置 10 个非桥接 + 1 个自定义 ACP = 11 个总控候选
    expect(within(coordGrid).getAllByRole('radio')).toHaveLength(11);
    expect(within(coordGrid).queryByTestId('strategy-coordinator-radio-trae')).toBeNull();

    // headless claude 不可选为总控，但已保存策略回显保留并展示温和提示
    const claudeRadio = within(editor).getByTestId('strategy-coordinator-radio-claude') as HTMLInputElement;
    expect(claudeRadio.disabled).toBe(true);
    expect(claudeRadio.checked).toBe(true);
    expect(within(editor).getByTestId('strategy-coordinator-dual-mode-note').textContent).toContain('无头流式');

    // 自定义 ACP 总控候选已启用可选
    const customRadio = within(editor).getByTestId(
      `strategy-coordinator-radio-${customAcp.id}`,
    ) as HTMLInputElement;
    expect(customRadio.disabled).toBe(false);
    expect(
      within(editor).getByTestId(`strategy-coordinator-option-${customAcp.id}`).textContent,
    ).toContain('我的 ACP 代理');

    // 可用池含 claude（带无头流式徽标）与自定义 ACP，不含未启用自定义 ACP
    expect((within(editor).getByTestId('strategy-available-checkbox-claude') as HTMLInputElement).checked).toBe(true);
    expect(within(editor).getByTestId(`strategy-available-option-${customAcp.id}`).textContent).toContain('我的 ACP 代理');
    expect(within(editor).queryByTestId(`strategy-available-option-${disabledCustom.id}`)).toBeNull();

    // 自定义 ACP 模型白名单 Tab 可见
    await user.click(within(editor).getByTestId(`strategy-whitelist-tab-${customAcp.id}`));
    expect(within(editor).getByTestId(`strategy-whitelist-panel-${customAcp.id}`)).toBeTruthy();

    // 切换到自定义 ACP 总控后保存成功
    await user.click(customRadio);
    await user.click(within(editor).getByTestId('strategy-editor-save'));
    await waitFor(() => expect(commands.some((c) => c.type === 'strategy.update')).toBe(true));
    const updateCmd = commands.find((c) => c.type === 'strategy.update')!;
    expect((updateCmd.payload as { coordinatorProvider: string }).coordinatorProvider).toBe(customAcp.id);
  });

  it('「仅选推荐」与 Claude 小池徽标仅作用于 agy，claude Tab 默认推荐 Claude 模型且不误贴小池标', async () => {
    const user = userEvent.setup();
    const baseCatalog = makeExtendedProviderCatalog().map((entry) => {
      if (entry.providerId !== 'agy') return entry;
      return {
        ...entry,
        models: entry.models.map((model) =>
          model.id.startsWith('claude-') ? { ...model, recommendedDefaultAllowed: true } : model,
        ),
      };
    });
    const existing = makeStrategy({
      id: 's-rec',
      coordinatorProvider: 'agy',
      coordinatorModel: 'gemini-4-neon',
      availableProviders: ['agy', 'claude'],
      allowedModelsByProvider: { agy: [], claude: [] },
    });
    renderWithWorkspace(<CollaborationStrategySection catalog={baseCatalog} />, {
      state: makeRuntimeState(makeSnapshot({ strategies: { [existing.id]: existing } })),
    });

    await user.click(screen.getByTestId('strategy-toggle-s-rec'));
    const editor = screen.getByTestId('strategy-editor-s-rec');

    // agy Tab：贴 Claude 小池标，仅选推荐排除 claude-*（即便 recommendedDefaultAllowed 为 true）
    expect(within(editor).getByTestId('strategy-claude-pool-badge').textContent).toBe('Claude 小池');
    await user.click(within(editor).getByTestId('allowed-models-recommended-agy'));
    expect(
      (within(editor).getByTestId('allowed-model-checkbox-agy-gemini-4-neon') as HTMLInputElement).checked,
    ).toBe(true);
    expect(
      (within(editor).getByTestId('allowed-model-checkbox-agy-claude-opus-5-5') as HTMLInputElement).checked,
    ).toBe(false);

    // claude Tab：绝不贴 Claude 小池标，仅选推荐勾选全部 Claude 模型
    await user.click(within(editor).getByTestId('strategy-whitelist-tab-claude'));
    expect(within(editor).queryByTestId('strategy-claude-pool-badge')).toBeNull();
    await user.click(within(editor).getByTestId('allowed-models-recommended-claude'));
    expect(
      (within(editor).getByTestId('allowed-model-checkbox-claude-claude-opus-4-6') as HTMLInputElement).checked,
    ).toBe(true);
    expect(
      (within(editor).getByTestId('allowed-model-checkbox-claude-claude-sonnet-4-6') as HTMLInputElement).checked,
    ).toBe(true);
  });

  it('api:* 渠道可与 CLI 混编任总控、停用未引用渠道自动隐藏而被引用时保留，且 Claude 模型不被小池规则误伤', async () => {
    const user = userEvent.setup();
    const apiEnabled = {
      id: 'api:mix-coord' as const,
      name: '直连总控 API',
      vendor: 'deepseek' as const,
      baseUrl: 'https://api.deepseek.com/v1',
      enabled: true,
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', enabled: true }],
      createdAt: TEST_TIME,
      updatedAt: TEST_TIME,
    };
    const apiDisabled = {
      ...apiEnabled,
      id: 'api:mix-disabled' as const,
      name: '停用直连渠道',
      enabled: false,
    };
    const apiCatalog = [
      {
        providerId: 'api:mix-coord' as const,
        displayName: '直连总控 API',
        available: true,
        acpSupported: false,
        probeSource: 'cli_fallback' as const,
        runtimeKind: 'api-agent' as const,
        supportsCoordinator: true,
        defaultModel: 'deepseek-chat',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat', locked: false, recommendedDefaultAllowed: true },
          { id: 'claude-mix-model', name: 'Claude Mix', locked: false, recommendedDefaultAllowed: true },
        ],
        supportedEfforts: ['low', 'medium', 'high'] as const,
        defaultEffort: 'high' as const,
        probedAt: TEST_TIME,
      },
      {
        providerId: 'api:mix-disabled' as const,
        displayName: '停用直连渠道',
        available: false,
        acpSupported: false,
        probeSource: 'cli_fallback' as const,
        runtimeKind: 'api-agent' as const,
        supportsCoordinator: true,
        defaultModel: 'deepseek-chat',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat', locked: false, recommendedDefaultAllowed: true },
        ],
        supportedEfforts: ['low', 'medium', 'high'] as const,
        defaultEffort: 'high' as const,
        probedAt: TEST_TIME,
      },
    ];
    const catalog: ProviderCatalogEntry[] = [
      ...makeProviderCatalog(),
      ...apiCatalog.map((entry) => ({ ...entry, supportedEfforts: [...entry.supportedEfforts] })),
    ];
    const existing = makeStrategy({
      id: 's-uses-disabled-api',
      name: '引用停用渠道的策略',
      coordinatorProvider: 'api:mix-disabled',
      availableProviders: ['agy', 'api:mix-disabled'],
      isDefault: false,
    });
    const snapshot = makeSnapshot({
      apiProviders: { 'api:mix-coord': apiEnabled, 'api:mix-disabled': apiDisabled },
      strategies: { [existing.id]: existing },
    });
    const probes = [
      { providerId: 'api:mix-coord' as const, available: true, runtimeKind: 'api-agent' as const, supportsCoordinator: true },
      { providerId: 'api:mix-disabled' as const, available: false, runtimeKind: 'api-agent' as const, supportsCoordinator: true },
    ];
    const { commands, sendCommand } = commandSpy();
    renderWithWorkspace(
      <CollaborationStrategySection catalog={catalog} probes={probes} />,
      { state: makeRuntimeState(snapshot), sendCommand },
    );

    await user.click(screen.getByTestId('strategy-create-button'));
    const editor = screen.getByTestId('strategy-editor-new');
    expect(editor.textContent).toContain(
      '单选 · 原生/双模 ACP 与直连 API 引擎可任总控',
    );
    expect(within(editor).getByTestId('strategy-coordinator-option-api:mix-coord')).toBeTruthy();
    expect(within(editor).queryByTestId('strategy-coordinator-option-api:mix-disabled')).toBeNull();
    expect(within(editor).queryByTestId('strategy-available-option-api:mix-disabled')).toBeNull();

    await user.click(within(editor).getByTestId('strategy-coordinator-radio-api:mix-coord'));
    expect(
      (within(editor).getByTestId('strategy-available-checkbox-api:mix-coord') as HTMLInputElement).checked,
    ).toBe(true);
    await user.click(within(editor).getByTestId('strategy-available-checkbox-agy'));

    await user.click(within(editor).getByTestId('strategy-whitelist-tab-api:mix-coord'));
    expect(within(editor).queryByTestId('strategy-claude-pool-badge')).toBeNull();
    await user.click(within(editor).getByTestId('allowed-models-recommended-api:mix-coord'));
    expect(
      (within(editor).getByTestId('allowed-model-checkbox-api:mix-coord-claude-mix-model') as HTMLInputElement).checked,
    ).toBe(true);

    await user.clear(within(editor).getByTestId('strategy-field-name'));
    await user.type(within(editor).getByTestId('strategy-field-name'), 'API 与 CLI 混编策略');
    await user.click(within(editor).getByTestId('strategy-editor-save'));
    await waitFor(() => expect(commands.some((c) => c.type === 'strategy.create')).toBe(true));
    const createCmd = commands.find((c) => c.type === 'strategy.create');
    expect(createCmd).toMatchObject({
      type: 'strategy.create',
      payload: {
        name: 'API 与 CLI 混编策略',
        coordinatorProvider: 'api:mix-coord',
        allowedModelsByProvider: {
          'api:mix-coord': expect.arrayContaining(['deepseek-chat', 'claude-mix-model']),
        },
      },
    });

    await user.click(screen.getByTestId('strategy-edit-button-s-uses-disabled-api'));
    const editEditor = screen.getByTestId('strategy-editor-s-uses-disabled-api');
    expect(within(editEditor).getByTestId('strategy-coordinator-option-api:mix-disabled')).toBeTruthy();
  });
});
