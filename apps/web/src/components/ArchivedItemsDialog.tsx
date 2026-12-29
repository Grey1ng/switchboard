import * as React from 'react';
import { Archive, RotateCcw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { listArchivedProjects, listArchivedRuns } from '@/lib/selectors';
import { useWorkspace } from '@/state/workspace';
import { cn } from '@/lib/utils';

function formatArchivedTime(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

export function ArchivedItemsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { runtime, state, notify } = useWorkspace();
  const [confirmProjectId, setConfirmProjectId] = React.useState<string | null>(null);
  const [confirmMemory, setConfirmMemory] = React.useState(false);
  const [confirmRunId, setConfirmRunId] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setConfirmProjectId(null);
      setConfirmMemory(false);
      setConfirmRunId(null);
    }
  }, [open]);

  const archivedProjects = listArchivedProjects(state.snapshot);
  const archivedRuns = listArchivedRuns(state.snapshot);
  const empty = archivedProjects.length === 0 && archivedRuns.length === 0;

  const restoreProject = async (projectId: string, name: string) => {
    setBusy(true);
    try {
      const result = await runtime.archiveProject(projectId, false);
      if (result && result.ok === false) {
        notify('error', `恢复项目失败：${result.error ?? '未知错误'}`);
        return;
      }
      notify('success', `已恢复项目「${name}」`);
    } catch (err) {
      notify('error', `恢复项目失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const removeProject = async (projectId: string, name: string) => {
    setBusy(true);
    try {
      const result = await runtime.deleteProject(projectId, {
        deleteSharedMemory: confirmMemory,
      });
      if (result && result.ok === false) {
        notify('error', `移除项目失败：${result.error ?? '未知错误'}`);
        return;
      }
      setConfirmProjectId(null);
      setConfirmMemory(false);
      notify('success', `已移除项目「${name}」`);
    } catch (err) {
      notify('error', `移除项目失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const restoreRun = async (runId: string, title: string) => {
    setBusy(true);
    try {
      const result = await runtime.archiveRun(runId, false);
      if (result && result.ok === false) {
        notify('error', `恢复对话失败：${result.error ?? '未知错误'}`);
        return;
      }
      notify('success', `已恢复对话「${title}」`);
    } catch (err) {
      notify('error', `恢复对话失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const removeRun = async (runId: string, title: string) => {
    setBusy(true);
    try {
      const result = await runtime.deleteRun(runId);
      if (result && result.ok === false) {
        notify('error', `删除对话失败：${result.error ?? '未知错误'}`);
        return;
      }
      setConfirmRunId(null);
      notify('success', `已删除对话「${title}」`);
    } catch (err) {
      notify('error', `删除对话失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-2xl rounded-2xl p-5"
        data-testid="archived-items-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Archive className="size-4 text-muted-foreground" aria-hidden="true" />
            已归档项目与对话
          </DialogTitle>
          <DialogDescription>
            恢复后重新显示在左侧栏；移除仅清理 Switchboard 记录与隔离临时工作区。
          </DialogDescription>
        </DialogHeader>

        {empty ? (
          <div
            className="rounded-xl border border-dashed border-border bg-muted/20 px-4 py-10 text-center text-xs text-muted-foreground"
            data-testid="archived-items-empty"
          >
            暂无已归档的项目或对话
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {archivedProjects.length > 0 && (
              <section
                className="flex flex-col gap-2"
                aria-label="已归档项目"
                data-testid="archived-projects-section"
              >
                <h3 className="text-xs font-medium text-muted-foreground">
                  已归档项目（{archivedProjects.length}）
                </h3>
                <div className="flex flex-col gap-2">
                  {archivedProjects.map((project) => (
                    <div
                      key={project.id}
                      className="flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2.5"
                      data-testid={`archived-project-row-${project.id}`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {project.name}
                          </span>
                          <span
                            className="max-w-md truncate font-mono text-[11px] text-muted-foreground"
                            title={project.repoPath}
                          >
                            {project.repoPath}
                          </span>
                          <span className="text-[11px] text-muted-foreground">
                            归档于 {formatArchivedTime(project.archivedAt)}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            variant="outline"
                            size="xs"
                            disabled={busy}
                            data-testid={`archived-project-restore-${project.id}`}
                            onClick={() => void restoreProject(project.id, project.name)}
                          >
                            <RotateCcw aria-hidden="true" />
                            恢复
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={busy}
                            className="text-destructive hover:text-destructive"
                            data-testid={`archived-project-remove-${project.id}`}
                            onClick={() => {
                              setConfirmRunId(null);
                              setConfirmMemory(false);
                              setConfirmProjectId(
                                confirmProjectId === project.id ? null : project.id,
                              );
                            }}
                          >
                            <Trash2 aria-hidden="true" />
                            移除
                          </Button>
                        </div>
                      </div>

                      {confirmProjectId === project.id && (
                        <div
                          className="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-2.5"
                          data-testid={`archived-project-confirm-panel-${project.id}`}
                        >
                          <p className="text-[11px] leading-relaxed text-muted-foreground">
                            仅移除 Switchboard 内的项目记录、对话与隔离临时工作区，绝对不会删除本地代码仓库目录。
                          </p>
                          <label className="flex items-center gap-2 text-[11px] text-foreground">
                            <input
                              type="checkbox"
                              checked={confirmMemory}
                              onChange={(event) => setConfirmMemory(event.target.checked)}
                              className="size-3.5 accent-primary"
                              data-testid={`archived-project-memory-checkbox-${project.id}`}
                            />
                            同时删除 Switchboard 平台内保存的该项目共享记忆
                          </label>
                          <div className="flex items-center justify-end gap-2">
                            <Button
                              variant="outline"
                              size="xs"
                              disabled={busy}
                              onClick={() => setConfirmProjectId(null)}
                            >
                              取消
                            </Button>
                            <Button
                              variant="destructive"
                              size="xs"
                              disabled={busy}
                              data-testid={`archived-project-confirm-remove-${project.id}`}
                              onClick={() => void removeProject(project.id, project.name)}
                            >
                              确认移除
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {archivedRuns.length > 0 && (
              <section
                className="flex flex-col gap-2"
                aria-label="已归档对话"
                data-testid="archived-runs-section"
              >
                <h3 className="text-xs font-medium text-muted-foreground">
                  已归档对话（{archivedRuns.length}）
                </h3>
                <div className="flex flex-col gap-2">
                  {archivedRuns.map((run) => {
                    const projectName =
                      state.snapshot.projects[run.projectId]?.name ?? '未关联项目';
                    return (
                      <div
                        key={run.id}
                        className="flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2.5"
                        data-testid={`archived-run-row-${run.id}`}
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="truncate text-xs font-medium text-foreground">
                              {run.title}
                            </span>
                            <span className="truncate text-[11px] text-muted-foreground">
                              所属项目：{projectName}
                            </span>
                            <span className="text-[11px] text-muted-foreground">
                              归档于 {formatArchivedTime(run.archivedAt)}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              variant="outline"
                              size="xs"
                              disabled={busy}
                              data-testid={`archived-run-restore-${run.id}`}
                              onClick={() => void restoreRun(run.id, run.title)}
                            >
                              <RotateCcw aria-hidden="true" />
                              恢复
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              className={cn(
                                'text-destructive hover:text-destructive',
                              )}
                              data-testid={`archived-run-delete-${run.id}`}
                              onClick={() => {
                                setConfirmProjectId(null);
                                setConfirmRunId(
                                  confirmRunId === run.id ? null : run.id,
                                );
                              }}
                            >
                              <Trash2 aria-hidden="true" />
                              删除
                            </Button>
                          </div>
                        </div>

                        {confirmRunId === run.id && (
                          <div
                            className="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-2.5"
                            data-testid={`archived-run-confirm-panel-${run.id}`}
                          >
                            <p className="text-[11px] leading-relaxed text-muted-foreground">
                              仅删除 Switchboard 内的该对话记录与隔离临时工作区，不会触碰本地代码仓库。
                            </p>
                            <div className="flex items-center justify-end gap-2">
                              <Button
                                variant="outline"
                                size="xs"
                                disabled={busy}
                                onClick={() => setConfirmRunId(null)}
                              >
                                取消
                              </Button>
                              <Button
                                variant="destructive"
                                size="xs"
                                disabled={busy}
                                data-testid={`archived-run-confirm-delete-${run.id}`}
                                onClick={() => void removeRun(run.id, run.title)}
                              >
                                确认删除
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
