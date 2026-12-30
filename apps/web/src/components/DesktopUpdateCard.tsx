import * as React from 'react';
import {
  AlertCircle,
  ArrowDownToLine,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { getDesktopBridge, type DesktopUpdateState } from '@/lib/desktop-bridge';
import { isActiveTask } from '@/lib/selectors';
import { useWorkspace } from '@/state/workspace';

const DEFAULT_RELEASES_URL = 'https://github.com/Grey1ng/switchboard/releases';

function formatSizeMb(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function extractFirstSummaryLine(notes?: string): string | null {
  if (!notes) return null;
  for (const rawLine of notes.split(/\r?\n/u)) {
    const cleaned = rawLine.replace(/^[#>*\-\s]+/u, '').trim();
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return null;
}

export function DesktopUpdateCard() {
  const { state, notify } = useWorkspace();
  const bridge = getDesktopBridge();
  const updater = bridge?.updater;

  const [updateState, setUpdateState] = React.useState<DesktopUpdateState | null>(null);
  const [dismissedVersion, setDismissedVersion] = React.useState<string | null>(null);
  const [dismissedReady, setDismissedReady] = React.useState(false);
  const [dismissedErrorKey, setDismissedErrorKey] = React.useState<string | null>(null);
  const [confirmActiveOpen, setConfirmActiveOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const autoInstallTriggeredRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    if (!updater) return;
    let active = true;
    void updater
      .getState()
      .then((initial) => {
        if (active) setUpdateState(initial);
      })
      .catch(() => undefined);
    const unsubscribe = updater.onStateChange((next) => {
      if (active) setUpdateState(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [updater]);

  const hasActiveWork = React.useMemo(() => {
    const hasActiveTasks = Object.values(state.snapshot.tasks).some(isActiveTask);
    const hasActiveStreams = Object.values(state.activeTurnStreams ?? {}).some(
      (item) => Boolean(item) && item.livePhase !== 'idle',
    );
    return hasActiveTasks || hasActiveStreams;
  }, [state.snapshot.tasks, state.activeTurnStreams]);

  React.useEffect(() => {
    if (!updateState) return;
    if (
      updateState.status === 'downloading' ||
      updateState.status === 'verifying' ||
      updateState.status === 'installing'
    ) {
      setConfirmActiveOpen(false);
      setDismissedReady(false);
      setDismissedErrorKey(null);
    } else if (updateState.status !== 'available') {
      setConfirmActiveOpen(false);
    }
    if (updateState.status !== 'ready') {
      setDismissedReady(false);
      autoInstallTriggeredRef.current = null;
    }
  }, [updateState?.status, updateState?.latestVersion]);

  React.useEffect(() => {
    if (!updater || !updateState) return;
    if (updateState.status !== 'ready' || updateState.installKind !== 'nsis') return;
    if (hasActiveWork) return;
    const triggerKey = updateState.downloadedFilePath ?? updateState.latestVersion ?? 'ready';
    if (autoInstallTriggeredRef.current === triggerKey) return;
    autoInstallTriggeredRef.current = triggerKey;
    void updater
      .installAndRestart()
      .then((result) => {
        if (!result.ok && result.error) {
          notify('error', `启动更新安装失败：${result.error}`);
        }
      })
      .catch((err) => {
        notify('error', `启动更新安装失败：${err instanceof Error ? err.message : String(err)}`);
      });
  }, [
    updater,
    updateState?.status,
    updateState?.installKind,
    updateState?.downloadedFilePath,
    updateState?.latestVersion,
    hasActiveWork,
    notify,
  ]);

  if (!bridge || !updater || !updateState) {
    return null;
  }

  const { status, installKind, latestVersion } = updateState;
  const versionKey = latestVersion ?? '__current__';
  const errorKey = `${updateState.errorMessage ?? ''}@${updateState.checkedAt ?? ''}`;

  if (status === 'idle' || status === 'checking' || status === 'up-to-date') {
    return null;
  }
  if (status === 'available' && dismissedVersion === versionKey) {
    return null;
  }
  if (status === 'ready' && dismissedReady) {
    return null;
  }
  if (status === 'error' && dismissedErrorKey === errorKey) {
    return null;
  }

  const releaseUrl = updateState.releaseUrl ?? DEFAULT_RELEASES_URL;
  const summaryLine = extractFirstSummaryLine(updateState.releaseNotes);
  const percent = Math.max(0, Math.min(100, Math.round(updateState.percent ?? 0)));
  const downloadedMb = formatSizeMb(updateState.downloadedBytes);
  const totalMb = formatSizeMb(updateState.assetSizeBytes);

  const startDownload = async () => {
    setConfirmActiveOpen(false);
    setBusy(true);
    try {
      await updater.download();
    } catch (err) {
      notify('error', `下载更新失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateNowClick = () => {
    if (hasActiveWork) {
      setConfirmActiveOpen(true);
      return;
    }
    void startDownload();
  };

  const handleSkipVersion = async () => {
    if (!latestVersion) return;
    setBusy(true);
    try {
      await updater.skipVersion(latestVersion);
    } catch (err) {
      notify('error', `跳过版本失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleCancelDownload = async () => {
    setBusy(true);
    try {
      await updater.cancelDownload();
    } catch (err) {
      notify('error', `取消下载失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleInstallAndRestart = async () => {
    setBusy(true);
    try {
      const result = await updater.installAndRestart();
      if (!result.ok && result.error) {
        notify('error', `启动更新安装失败：${result.error}`);
      }
    } catch (err) {
      notify('error', `启动更新安装失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleOpenRelease = () => {
    void bridge.openExternal(releaseUrl);
  };

  const handleRetry = async () => {
    setDismissedErrorKey(null);
    setBusy(true);
    try {
      if (installKind === 'nsis' && latestVersion) {
        await updater.download();
      } else {
        await updater.check({ manual: true });
      }
    } catch (err) {
      notify('error', `重试更新失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="shrink-0 px-2 pb-2">
      <div
        data-testid="desktop-update-card"
        data-status={status}
        className="flex flex-col gap-2 rounded-xl border border-sidebar-border bg-card p-2.5 shadow-xs"
      >
        {status === 'available' && (
          <>
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <ArrowDownToLine className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                发现新版本 {latestVersion ? `v${latestVersion}` : ''}
              </span>
            </div>

            {installKind === 'portable' ? (
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                当前为绿色便携版，需手动下载新版覆盖。
              </p>
            ) : installKind === 'dev' ? (
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                当前为开发模式，不支持原地覆盖安装。
              </p>
            ) : summaryLine ? (
              <p className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                {summaryLine}
              </p>
            ) : null}

            {confirmActiveOpen ? (
              <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/60 p-2">
                <p className="text-[11px] leading-relaxed text-foreground">
                  当前有运行中任务，更新将重启应用。
                </p>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    disabled={busy}
                    data-testid="update-confirm-active-button"
                    onClick={() => void startDownload()}
                  >
                    继续更新
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setConfirmActiveOpen(false)}
                  >
                    取消
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-1">
                {installKind === 'nsis' ? (
                  <Button
                    type="button"
                    size="xs"
                    disabled={busy}
                    data-testid="update-now-button"
                    onClick={handleUpdateNowClick}
                  >
                    立即更新
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="xs"
                    disabled={busy}
                    data-testid="update-open-release-button"
                    onClick={handleOpenRelease}
                  >
                    <ExternalLink className="size-3" aria-hidden="true" />
                    {installKind === 'portable' ? '前往下载新版' : '前往发版页'}
                  </Button>
                )}
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  data-testid="update-later-button"
                  onClick={() => setDismissedVersion(versionKey)}
                >
                  稍后
                </Button>
                {installKind !== 'dev' && latestVersion && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    data-testid="update-skip-button"
                    onClick={() => void handleSkipVersion()}
                  >
                    跳过此版本
                  </Button>
                )}
              </div>
            )}
          </>
        )}

        {(status === 'downloading' || status === 'verifying') && (
          <>
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <LoaderCircle
                className="size-3.5 shrink-0 animate-spin text-muted-foreground"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate">
                {status === 'verifying' ? '正在校验安装包…' : '正在下载更新…'}
              </span>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                {percent}%
              </span>
            </div>

            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all"
                style={{ width: `${percent}%` }}
              />
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span className="min-w-0 truncate font-mono tabular-nums">
                {status === 'verifying'
                  ? 'SHA-256 完整性校验中'
                  : downloadedMb && totalMb
                    ? `${downloadedMb} / ${totalMb}`
                    : downloadedMb ?? '准备下载…'}
              </span>
              {status === 'downloading' && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  data-testid="update-cancel-button"
                  onClick={() => void handleCancelDownload()}
                >
                  取消
                </Button>
              )}
            </div>
          </>
        )}

        {status === 'ready' && (
          <>
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <RefreshCw className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                新版本 {latestVersion ? `v${latestVersion}` : ''} 已就绪
              </span>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {hasActiveWork
                ? '当前有运行中任务，未自动重启；可在合适时重启并完成安装。'
                : '安装包已通过校验，重启即可完成覆盖更新。'}
            </p>
            <div className="flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="xs"
                disabled={busy}
                data-testid="update-restart-button"
                onClick={() => void handleInstallAndRestart()}
              >
                立即重启并安装
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy}
                data-testid="update-later-button"
                onClick={() => setDismissedReady(true)}
              >
                稍后
              </Button>
            </div>
          </>
        )}

        {status === 'installing' && (
          <>
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <LoaderCircle
                className="size-3.5 shrink-0 animate-spin text-muted-foreground"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate">正在应用更新并重启…</span>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              正在安全停止本地服务并覆盖安装，完成后将自动重启。
            </p>
          </>
        )}

        {status === 'error' && (
          <>
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <AlertCircle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">更新遇到问题</span>
              <button
                type="button"
                aria-label="关闭更新提示"
                data-testid="update-dismiss-error-button"
                onClick={() => setDismissedErrorKey(errorKey)}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </div>
            <p className="break-words text-[11px] leading-relaxed text-destructive">
              {updateState.errorMessage ?? '更新失败，请稍后重试或前往浏览器下载。'}
            </p>
            <div className="flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                data-testid="update-retry-button"
                onClick={() => void handleRetry()}
              >
                重试
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy}
                data-testid="update-open-release-button"
                onClick={handleOpenRelease}
              >
                浏览器下载
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
