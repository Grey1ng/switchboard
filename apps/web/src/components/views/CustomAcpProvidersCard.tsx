import * as React from 'react';
import {
  Check,
  LoaderCircle,
  Pencil,
  Plus,
  PlugZap,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { CUSTOM_ACP_PROVIDER_ID_REGEX } from '@switchboard/contracts';
import type { CustomAcpProvider, ProviderCatalogEntry } from '@switchboard/contracts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { useWorkspace } from '@/state/workspace';

export interface CustomAcpProvidersCardProps {
  catalog?: ProviderCatalogEntry[];
  onCatalogChanged?: () => void | Promise<void>;
}

interface TestFeedback {
  ok: boolean;
  text: string;
}

export function parseCustomAcpArgs(raw: string): string[] {
  const result: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|([^\s]+)/gu;
  let match: RegExpExecArray | null = pattern.exec(raw);
  while (match) {
    result.push(match[1] ?? match[2] ?? match[3] ?? '');
    match = pattern.exec(raw);
  }
  return result.filter((item) => item.length > 0);
}

function formatArgsForInput(args: string[]): string {
  return args.map((arg) => (/\s/u.test(arg) ? `"${arg}"` : arg)).join(' ');
}

function normalizeSlugSource(raw: string): string {
  return raw
    .trim()
    .replace(/^custom-acp:/iu, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/gu, '');
}

function autoSlugFromName(name: string): string {
  const normalized = normalizeSlugSource(name);
  if (normalized && /^[a-z0-9]/u.test(normalized)) return normalized;
  return `agent-${Math.random().toString(36).slice(2, 6)}`;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export function CustomAcpProvidersCard({
  onCatalogChanged,
}: CustomAcpProvidersCardProps) {
  const { runtime, state, sendCommand, notify } = useWorkspace();
  const customMap = state.snapshot.customAcpProviders ?? {};
  const providers = React.useMemo(
    () =>
      Object.values(customMap).sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      ),
    [customMap],
  );

  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [formOpen, setFormOpen] = React.useState(false);
  const [name, setName] = React.useState('');
  const [slugInput, setSlugInput] = React.useState('');
  const [slugTouched, setSlugTouched] = React.useState(false);
  const [command, setCommand] = React.useState('');
  const [argsInput, setArgsInput] = React.useState('');
  const [envKeysInput, setEnvKeysInput] = React.useState('');
  const [enabled, setEnabled] = React.useState(true);
  const [busy, setBusy] = React.useState<'form-test' | 'save' | 'toggle' | 'delete' | null>(null);
  const [rowTestBusyId, setRowTestBusyId] = React.useState<string | null>(null);
  const [testFeedback, setTestFeedback] = React.useState<TestFeedback | null>(null);
  const [rowTestFeedback, setRowTestFeedback] = React.useState<Record<string, TestFeedback>>({});
  const [formError, setFormError] = React.useState<string | null>(null);
  const [listError, setListError] = React.useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = React.useState<string | null>(null);

  const resetForm = () => {
    setEditingId(null);
    setFormOpen(false);
    setName('');
    setSlugInput('');
    setSlugTouched(false);
    setCommand('');
    setArgsInput('');
    setEnvKeysInput('');
    setEnabled(true);
    setTestFeedback(null);
    setFormError(null);
  };

  const openCreateForm = () => {
    resetForm();
    setFormOpen(true);
    setConfirmDeleteId(null);
  };

  const openEditForm = (provider: CustomAcpProvider) => {
    setEditingId(provider.id);
    setFormOpen(true);
    setName(provider.name);
    setSlugInput(provider.id.replace(/^custom-acp:/u, ''));
    setSlugTouched(true);
    setCommand(provider.command);
    setArgsInput(formatArgsForInput(provider.args));
    setEnvKeysInput((provider.envKeys ?? []).join(', '));
    setEnabled(provider.enabled);
    setTestFeedback(null);
    setFormError(null);
    setConfirmDeleteId(null);
  };

  const cleanSlug = normalizeSlugSource(slugInput);
  const previewId =
    editingId ??
    `custom-acp:${cleanSlug || (name.trim() ? autoSlugFromName(name) : '<slug>')}`;

  const runTest = async (targetCommand: string, targetArgs: string[]) => {
    const trimmedCommand = targetCommand.trim();
    if (!trimmedCommand) {
      return { ok: false, text: '测试失败：请先填写可执行命令' } satisfies TestFeedback;
    }
    if (typeof runtime.testCustomAcpProvider !== 'function') {
      return { ok: false, text: '测试失败：当前客户端不支持自定义 ACP 连通测试' } satisfies TestFeedback;
    }
    try {
      const result = await runtime.testCustomAcpProvider({
        command: trimmedCommand,
        args: targetArgs,
      });
      if (result.ok && result.available && result.acpSupported) {
        const parts = ['ACP 握手通过'];
        if (result.version) parts.push(`版本 ${result.version}`);
        return {
          ok: true,
          text: `连接成功：${result.executablePath ?? trimmedCommand} · ${parts.join(' · ')}`,
        } satisfies TestFeedback;
      }
      return {
        ok: false,
        text: `测试失败：${result.error ?? (result.available ? 'ACP 握手未通过' : '命令不可达')}`,
      } satisfies TestFeedback;
    } catch (err) {
      return { ok: false, text: `测试失败：${errorMessage(err, '连通测试异常')}` } satisfies TestFeedback;
    }
  };

  const handleFormTest = async () => {
    if (busy) return;
    setBusy('form-test');
    setTestFeedback(null);
    setFormError(null);
    try {
      const feedback = await runTest(command, parseCustomAcpArgs(argsInput));
      setTestFeedback(feedback);
    } finally {
      setBusy(null);
    }
  };

  const handleRowTest = async (provider: CustomAcpProvider) => {
    if (rowTestBusyId) return;
    setRowTestBusyId(provider.id);
    try {
      const feedback = await runTest(provider.command, provider.args);
      setRowTestFeedback((prev) => ({ ...prev, [provider.id]: feedback }));
    } finally {
      setRowTestBusyId(null);
    }
  };

  const submitUpsert = async (
    payload: {
      id?: string;
      slug?: string;
      name: string;
      command: string;
      args: string[];
      envKeys?: string[];
      enabled: boolean;
    },
  ) => {
    if (typeof runtime.upsertCustomAcpProvider === 'function') {
      return runtime.upsertCustomAcpProvider(payload);
    }
    return sendCommand({ type: 'provider.customAcp.upsert', payload });
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const trimmedName = name.trim();
    const trimmedCommand = command.trim();
    if (!trimmedName) {
      setFormError('请填写展示名称');
      return;
    }
    if (!trimmedCommand) {
      setFormError('请填写可执行命令');
      return;
    }
    let payloadId: { id?: string; slug?: string };
    if (editingId) {
      payloadId = { id: editingId };
    } else {
      const finalSlug = cleanSlug || autoSlugFromName(trimmedName);
      const fullId = `custom-acp:${finalSlug}`;
      if (!CUSTOM_ACP_PROVIDER_ID_REGEX.test(fullId)) {
        setFormError(
          '标识 Slug 不合法：仅支持小写字母、数字和连字符（以字母或数字开头，最长 40 位）',
        );
        return;
      }
      payloadId = { slug: finalSlug };
    }
    const envKeys = envKeysInput
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    setBusy('save');
    setFormError(null);
    setListError(null);
    try {
      const result = await submitUpsert({
        ...payloadId,
        name: trimmedName,
        command: trimmedCommand,
        args: parseCustomAcpArgs(argsInput),
        envKeys,
        enabled,
      });
      if (!result.ok) {
        setFormError(result.error ?? '保存自定义 ACP CLI 失败');
        return;
      }
      notify('success', editingId ? '已保存自定义 ACP CLI' : '已添加自定义 ACP CLI');
      resetForm();
      await onCatalogChanged?.();
    } catch (err) {
      setFormError(errorMessage(err, '保存自定义 ACP CLI 失败'));
    } finally {
      setBusy(null);
    }
  };

  const handleToggleEnabled = async (provider: CustomAcpProvider) => {
    if (busy) return;
    setBusy('toggle');
    setListError(null);
    try {
      const result = await submitUpsert({
        id: provider.id,
        name: provider.name,
        command: provider.command,
        args: provider.args,
        ...(provider.envKeys ? { envKeys: provider.envKeys } : {}),
        enabled: !provider.enabled,
      });
      if (!result.ok) {
        setListError(result.error ?? '切换启用状态失败');
        return;
      }
      await onCatalogChanged?.();
    } catch (err) {
      setListError(errorMessage(err, '切换启用状态失败'));
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async (provider: CustomAcpProvider) => {
    if (busy) return;
    setBusy('delete');
    setListError(null);
    try {
      const result =
        typeof runtime.deleteCustomAcpProvider === 'function'
          ? await runtime.deleteCustomAcpProvider(provider.id)
          : await sendCommand({
              type: 'provider.customAcp.delete',
              payload: { providerId: provider.id },
            });
      if (!result.ok) {
        setListError(result.error ?? '删除自定义 ACP CLI 失败');
        return;
      }
      setConfirmDeleteId(null);
      notify('success', `已删除自定义 ACP CLI「${provider.name}」`);
      if (editingId === provider.id) resetForm();
      await onCatalogChanged?.();
    } catch (err) {
      setListError(errorMessage(err, '删除自定义 ACP CLI 失败'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-3"
      data-testid="custom-acp-card"
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <Terminal className="size-3.5 text-muted-foreground" aria-hidden="true" />
            自定义 ACP CLI
            <Badge variant="secondary" className="tabular-nums" data-testid="custom-acp-count">
              {providers.length}
            </Badge>
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            接入任意支持 ACP stdio 协议的命令行代理；保存后自动进入模型协作策略与新建项目可选池。
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={openCreateForm}
          data-testid="custom-acp-add-button"
        >
          <Plus aria-hidden="true" />
          添加自定义 ACP
        </Button>
      </div>

      {listError && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
          data-testid="custom-acp-error"
        >
          {listError}
        </div>
      )}

      {providers.length === 0 ? (
        <div className="text-[11px] text-muted-foreground" data-testid="custom-acp-empty">
          尚未配置自定义 ACP CLI，点击右上角「添加自定义 ACP」接入你的专属命令行代理。
        </div>
      ) : (
        <div className="flex flex-col gap-1.5" data-testid="custom-acp-list">
          {providers.map((provider) => {
            const confirming = confirmDeleteId === provider.id;
            const feedback = rowTestFeedback[provider.id];
            return (
              <div
                key={provider.id}
                className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/20 px-2.5 py-1.5"
                data-testid={`custom-acp-item-${provider.id}`}
              >
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="font-medium text-foreground">{provider.name}</span>
                  <span className="font-mono text-[10px] text-muted-foreground">{provider.id}</span>
                  <span
                    className="min-w-0 max-w-full flex-1 truncate font-mono text-[10px] text-muted-foreground"
                    title={[provider.command, ...provider.args].join(' ')}
                  >
                    {[provider.command, ...provider.args].join(' ')}
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={provider.enabled}
                    disabled={busy !== null}
                    onClick={() => void handleToggleEnabled(provider)}
                    className="inline-flex items-center"
                    data-testid={`custom-acp-toggle-enabled-${provider.id}`}
                  >
                    <Badge variant={provider.enabled ? 'success' : 'secondary'}>
                      {provider.enabled ? '已启用' : '已停用'}
                    </Badge>
                  </button>
                  <div className="ml-auto flex items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={rowTestBusyId !== null || busy !== null}
                      onClick={() => void handleRowTest(provider)}
                      data-testid={`custom-acp-item-test-${provider.id}`}
                    >
                      {rowTestBusyId === provider.id ? (
                        <LoaderCircle className="animate-spin" aria-hidden="true" />
                      ) : (
                        <PlugZap aria-hidden="true" />
                      )}
                      测试连接
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => openEditForm(provider)}
                      data-testid={`custom-acp-edit-${provider.id}`}
                    >
                      <Pencil aria-hidden="true" />
                      编辑
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        setConfirmDeleteId(confirming ? null : provider.id)
                      }
                      data-testid={`custom-acp-delete-${provider.id}`}
                    >
                      <Trash2 aria-hidden="true" />
                      删除
                    </Button>
                  </div>
                </div>
                {feedback && (
                  <div
                    className={cn(
                      'text-[10px]',
                      feedback.ok ? 'text-success' : 'text-destructive',
                    )}
                    data-testid={`custom-acp-item-test-result-${provider.id}`}
                  >
                    {feedback.text}
                  </div>
                )}
                {confirming && (
                  <div
                    className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/30 bg-destructive/8 px-2 py-1.5 text-[11px] text-destructive"
                    data-testid={`custom-acp-delete-confirm-${provider.id}`}
                  >
                    <span className="min-w-0 flex-1">
                      确认删除「{provider.name}」？若已被策略或项目引用，后端将拒绝删除。
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setConfirmDeleteId(null)}
                      data-testid={`custom-acp-delete-cancel-${provider.id}`}
                    >
                      取消
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="xs"
                      disabled={busy !== null}
                      onClick={() => void handleDelete(provider)}
                      data-testid={`custom-acp-delete-confirm-button-${provider.id}`}
                    >
                      确认删除
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {formOpen && (
        <form
          className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/20 p-3"
          onSubmit={handleSave}
          data-testid="custom-acp-form"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">
              {editingId ? '编辑自定义 ACP CLI' : '新增自定义 ACP CLI'}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="关闭自定义 ACP 表单"
              onClick={resetForm}
            >
              <X aria-hidden="true" />
            </Button>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor="custom-acp-name-input">展示名称（必填）</Label>
              <Input
                id="custom-acp-name-input"
                value={name}
                maxLength={60}
                placeholder="例如：My ACP Agent"
                onChange={(event) => {
                  const value = event.target.value;
                  setName(value);
                  if (!editingId && !slugTouched) setSlugInput(normalizeSlugSource(value));
                }}
                data-testid="custom-acp-name-input"
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="custom-acp-slug-input">标识 Slug（custom-acp:&lt;slug&gt;）</Label>
              {editingId ? (
                <Input
                  id="custom-acp-slug-input"
                  value={editingId}
                  readOnly
                  className="font-mono"
                  data-testid="custom-acp-slug-input"
                />
              ) : (
                <Input
                  id="custom-acp-slug-input"
                  value={slugInput}
                  placeholder="留空自动按名称生成"
                  className="font-mono"
                  onChange={(event) => {
                    setSlugTouched(true);
                    setSlugInput(event.target.value);
                  }}
                  data-testid="custom-acp-slug-input"
                />
              )}
              <span className="font-mono text-[10px] text-muted-foreground">ID：{previewId}</span>
            </div>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor="custom-acp-command-input">可执行命令（必填）</Label>
              <Input
                id="custom-acp-command-input"
                value={command}
                placeholder="例如 my-acp-cli 或 C:\tools\agent.exe"
                className="font-mono"
                onChange={(event) => setCommand(event.target.value)}
                data-testid="custom-acp-command-input"
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="custom-acp-args-input">启动参数（空格分隔，支持引号包裹）</Label>
              <Input
                id="custom-acp-args-input"
                value={argsInput}
                placeholder="例如 --acp --quiet"
                className="font-mono"
                onChange={(event) => setArgsInput(event.target.value)}
                data-testid="custom-acp-args-input"
              />
            </div>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor="custom-acp-env-keys-input">
                透传环境变量名（仅填环境变量名，不填写或保存密钥值，逗号分隔）
              </Label>
              <Input
                id="custom-acp-env-keys-input"
                value={envKeysInput}
                placeholder="例如 MY_AGENT_TOKEN"
                className="font-mono"
                onChange={(event) => setEnvKeysInput(event.target.value)}
                data-testid="custom-acp-env-keys-input"
              />
            </div>
            <label className="flex items-center gap-2 self-end pb-1.5 text-[11px] text-foreground">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(event) => setEnabled(event.target.checked)}
                className="size-3.5 accent-primary"
                data-testid="custom-acp-enabled-input"
              />
              启用该引擎（默认开启）
            </label>
          </div>

          {testFeedback && (
            <div
              className={cn(
                'flex items-start gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px]',
                testFeedback.ok
                  ? 'border-success/30 bg-success/10 text-success'
                  : 'border-destructive/30 bg-destructive/10 text-destructive',
              )}
              data-testid="custom-acp-test-result"
              data-ok={testFeedback.ok ? 'true' : 'false'}
            >
              {testFeedback.ok && <Check className="mt-0.5 size-3 shrink-0" aria-hidden="true" />}
              <span className="break-all">{testFeedback.text}</span>
            </div>
          )}

          {formError && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
              data-testid="custom-acp-form-error"
            >
              {formError}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onClick={() => void handleFormTest()}
              data-testid="custom-acp-form-test"
            >
              {busy === 'form-test' ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : (
                <PlugZap aria-hidden="true" />
              )}
              测试连接
            </Button>
            <span className="text-[10px] text-muted-foreground">
              测试仅探测命令可达性与 ACP initialize 握手，不修改全局配置
            </span>
            <div className="ml-auto flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={resetForm}
                data-testid="custom-acp-form-cancel"
              >
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={busy !== null}
                data-testid="custom-acp-form-save"
              >
                {busy === 'save' ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : null}
                保存
              </Button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
