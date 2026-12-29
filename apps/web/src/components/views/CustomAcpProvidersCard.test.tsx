// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CustomAcpProvider } from '@switchboard/contracts';
import type { SwitchboardClientRuntime } from '@switchboard/client-runtime';
import { CustomAcpProvidersCard, parseCustomAcpArgs } from '@/components/views/CustomAcpProvidersCard';
import { makeRuntimeState, makeSnapshot, renderWithWorkspace, TEST_TIME } from '@/test-utils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeCustomAcp(overrides: Partial<CustomAcpProvider> = {}): CustomAcpProvider {
  return {
    id: 'custom-acp:my-agent',
    name: '我的 ACP 代理',
    command: 'my-agent.exe',
    args: ['--acp'],
    envKeys: ['MY_AGENT_TOKEN'],
    enabled: true,
    createdAt: TEST_TIME,
    updatedAt: TEST_TIME,
    ...overrides,
  };
}

describe('CustomAcpProvidersCard 自定义 ACP CLI 管理', () => {
  it('支持引号参数解析与空态紧凑展示', () => {
    expect(parseCustomAcpArgs('--acp --label "hello world" \'quoted path\' plain')).toEqual([
      '--acp',
      '--label',
      'hello world',
      'quoted path',
      'plain',
    ]);
    renderWithWorkspace(<CustomAcpProvidersCard />, {
      state: makeRuntimeState(makeSnapshot()),
    });
    expect(screen.getByTestId('custom-acp-count').textContent).toBe('0');
    expect(screen.getByTestId('custom-acp-empty').textContent).toContain('尚未配置自定义 ACP CLI');
    expect(screen.queryByTestId('custom-acp-form')).toBeNull();
  });

  it('添加自定义 ACP：表单默认折叠，校验必填并提交 upsertCustomAcpProvider 后刷新目录与收起表单', async () => {
    const user = userEvent.setup();
    const upsertCustomAcpProvider = vi.fn(async () => ({ ok: true as const, events: [] }));
    const onCatalogChanged = vi.fn(async () => undefined);
    const notify = vi.fn();
    const runtime = { upsertCustomAcpProvider } as unknown as SwitchboardClientRuntime;
    renderWithWorkspace(<CustomAcpProvidersCard onCatalogChanged={onCatalogChanged} />, {
      runtime,
      notify,
      state: makeRuntimeState(makeSnapshot()),
    });

    expect(screen.queryByTestId('custom-acp-form')).toBeNull();
    await user.click(screen.getByTestId('custom-acp-add-button'));
    expect(screen.getByTestId('custom-acp-form')).toBeTruthy();

    await user.click(screen.getByTestId('custom-acp-form-save'));
    expect(screen.getByTestId('custom-acp-form-error').textContent).toContain('请填写展示名称');

    await user.type(screen.getByTestId('custom-acp-name-input'), 'My ACP Agent');
    expect((screen.getByTestId('custom-acp-slug-input') as HTMLInputElement).value).toBe('my-acp-agent');
    await user.clear(screen.getByTestId('custom-acp-slug-input'));
    await user.type(screen.getByTestId('custom-acp-slug-input'), 'my-acp-custom');
    await user.type(screen.getByTestId('custom-acp-command-input'), 'my-agent.exe');
    await user.type(screen.getByTestId('custom-acp-args-input'), '--acp --name "my proxy"');
    await user.type(screen.getByTestId('custom-acp-env-keys-input'), 'TOKEN_A, TOKEN_B');

    await user.click(screen.getByTestId('custom-acp-form-save'));
    await waitFor(() => expect(upsertCustomAcpProvider).toHaveBeenCalledTimes(1));
    expect(upsertCustomAcpProvider).toHaveBeenCalledWith({
      slug: 'my-acp-custom',
      name: 'My ACP Agent',
      command: 'my-agent.exe',
      args: ['--acp', '--name', 'my proxy'],
      envKeys: ['TOKEN_A', 'TOKEN_B'],
      enabled: true,
    });
    await waitFor(() => expect(onCatalogChanged).toHaveBeenCalledTimes(1));
    expect(notify).toHaveBeenCalledWith('success', '已添加自定义 ACP CLI');
    await waitFor(() => expect(screen.queryByTestId('custom-acp-form')).toBeNull());
  });

  it('表单内「测试连接」展示成功路径/版本/ACP 握手通过及失败原因', async () => {
    const user = userEvent.setup();
    const testCustomAcpProvider = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        available: true,
        executablePath: 'C:\\tools\\agent.exe',
        version: '1.2.3',
        acpSupported: true,
      })
      .mockResolvedValueOnce({
        ok: true,
        available: false,
        acpSupported: false,
        error: '命令未找到：no-such-agent',
      });
    const runtime = { testCustomAcpProvider } as unknown as SwitchboardClientRuntime;
    renderWithWorkspace(<CustomAcpProvidersCard />, {
      runtime,
      state: makeRuntimeState(makeSnapshot()),
    });

    await user.click(screen.getByTestId('custom-acp-add-button'));
    await user.click(screen.getByTestId('custom-acp-form-test'));
    expect(screen.getByTestId('custom-acp-test-result').textContent).toContain('请先填写可执行命令');

    await user.type(screen.getByTestId('custom-acp-command-input'), 'agent.exe');
    await user.type(screen.getByTestId('custom-acp-args-input'), '--acp --quiet');
    await user.click(screen.getByTestId('custom-acp-form-test'));

    await waitFor(() => expect(testCustomAcpProvider).toHaveBeenCalledTimes(1));
    expect(testCustomAcpProvider).toHaveBeenLastCalledWith({
      command: 'agent.exe',
      args: ['--acp', '--quiet'],
    });
    await waitFor(() =>
      expect(screen.getByTestId('custom-acp-test-result').getAttribute('data-ok')).toBe('true'),
    );
    const successText = screen.getByTestId('custom-acp-test-result').textContent ?? '';
    expect(successText).toContain('C:\\tools\\agent.exe');
    expect(successText).toContain('版本 1.2.3');
    expect(successText).toContain('ACP 握手通过');

    await user.click(screen.getByTestId('custom-acp-form-test'));
    await waitFor(() => expect(testCustomAcpProvider).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId('custom-acp-test-result').getAttribute('data-ok')).toBe('false'),
    );
    expect(screen.getByTestId('custom-acp-test-result').textContent).toContain('命令未找到');
  });

  it('编辑回填（ID 只读）与启用停用切换走带 id 的 upsert payload', async () => {
    const user = userEvent.setup();
    const provider = makeCustomAcp();
    const upsertCustomAcpProvider = vi.fn(async () => ({ ok: true as const, events: [] }));
    const onCatalogChanged = vi.fn(async () => undefined);
    const runtime = { upsertCustomAcpProvider } as unknown as SwitchboardClientRuntime;
    renderWithWorkspace(<CustomAcpProvidersCard onCatalogChanged={onCatalogChanged} />, {
      runtime,
      state: makeRuntimeState(
        makeSnapshot({ customAcpProviders: { [provider.id]: provider } }),
      ),
    });

    expect(screen.getByTestId('custom-acp-item-custom-acp:my-agent').textContent).toContain('我的 ACP 代理');
    await user.click(screen.getByTestId('custom-acp-edit-custom-acp:my-agent'));
    expect((screen.getByTestId('custom-acp-slug-input') as HTMLInputElement).readOnly).toBe(true);
    expect((screen.getByTestId('custom-acp-slug-input') as HTMLInputElement).value).toBe('custom-acp:my-agent');
    await user.clear(screen.getByTestId('custom-acp-name-input'));
    await user.type(screen.getByTestId('custom-acp-name-input'), '改名后的代理');
    await user.click(screen.getByTestId('custom-acp-form-save'));

    await waitFor(() => expect(upsertCustomAcpProvider).toHaveBeenCalledTimes(1));
    expect(upsertCustomAcpProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'custom-acp:my-agent',
        name: '改名后的代理',
      }),
    );
    await waitFor(() => expect(onCatalogChanged).toHaveBeenCalledTimes(1));

    await user.click(screen.getByTestId('custom-acp-toggle-enabled-custom-acp:my-agent'));
    await waitFor(() => expect(upsertCustomAcpProvider).toHaveBeenCalledTimes(2));
    expect(upsertCustomAcpProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'custom-acp:my-agent',
        enabled: false,
      }),
    );
  });

  it('内联双态确认删除（不走 window.confirm），PROVIDER_IN_USE 时展示中文阻断原因', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm');
    const provider = makeCustomAcp();
    const blockedMessage =
      '无法删除自定义 ACP 引擎：正被策略「全栈协作策略」引用，请先在策略中移除（PROVIDER_IN_USE）';
    const deleteCustomAcpProvider = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: blockedMessage })
      .mockResolvedValueOnce({ ok: true, events: [] });
    const onCatalogChanged = vi.fn(async () => undefined);
    const runtime = { deleteCustomAcpProvider } as unknown as SwitchboardClientRuntime;
    renderWithWorkspace(<CustomAcpProvidersCard onCatalogChanged={onCatalogChanged} />, {
      runtime,
      state: makeRuntimeState(
        makeSnapshot({ customAcpProviders: { [provider.id]: provider } }),
      ),
    });

    const item = screen.getByTestId('custom-acp-item-custom-acp:my-agent');
    await user.click(within(item).getByTestId('custom-acp-delete-custom-acp:my-agent'));
    const confirmBox = screen.getByTestId('custom-acp-delete-confirm-custom-acp:my-agent');
    expect(confirmBox.textContent).toContain('确认删除');
    await user.click(
      within(confirmBox).getByTestId('custom-acp-delete-cancel-custom-acp:my-agent'),
    );
    expect(screen.queryByTestId('custom-acp-delete-confirm-custom-acp:my-agent')).toBeNull();
    expect(deleteCustomAcpProvider).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('custom-acp-delete-custom-acp:my-agent'));
    await user.click(screen.getByTestId('custom-acp-delete-confirm-button-custom-acp:my-agent'));
    await waitFor(() => expect(deleteCustomAcpProvider).toHaveBeenCalledTimes(1));
    expect(deleteCustomAcpProvider).toHaveBeenLastCalledWith('custom-acp:my-agent');
    await waitFor(() =>
      expect(screen.getByTestId('custom-acp-error').textContent).toContain(blockedMessage),
    );
    expect(confirmSpy).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('custom-acp-delete-confirm-button-custom-acp:my-agent'));
    await waitFor(() => expect(deleteCustomAcpProvider).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByTestId('custom-acp-delete-confirm-custom-acp:my-agent')).toBeNull(),
    );
    expect(onCatalogChanged).toHaveBeenCalledTimes(1);
  });
});
