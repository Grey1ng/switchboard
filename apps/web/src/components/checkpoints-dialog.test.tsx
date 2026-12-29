// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { CheckpointsDialog } from '@/components/CheckpointsDialog';
import {
  buildWorkspaceValue,
  makeCheckpoint,
  makeProject,
  makeRun,
  makeRuntimeState,
  makeSnapshot,
  makeTask,
  renderWithWorkspace,
} from '@/test-utils';

afterEach(() => {
  cleanup();
});

describe('CheckpointsDialog（CP-2 差异预览与原子联动回滚）', () => {
  it('支持预览差异，且存在活跃任务时高亮警告并走一键「静默停机并回滚」（quiesceActive: true）', async () => {
    const previewCheckpointDiff = vi.fn(async () => ({
      ok: true,
      checkpointId: 'cp1',
      fromRef: 'refs/switchboard/checkpoints/r1/1',
      toRef: 'collab/run-r1',
      diff: 'diff --git a/src/app.ts b/src/app.ts\n+export const x = 2;\n',
    }));
    const rollbackCheckpoint = vi.fn(async () => ({
      ok: true,
      runId: 'r1',
      targetCheckpointId: 'cp1',
      backupCheckpoint: makeCheckpoint({
        id: 'cp-bkp',
        seq: 5,
        kind: 'PRE_ROLLBACK_BACKUP',
        label: '回滚前备份',
      }),
      revertedTaskIds: ['t2'],
      targetCommitSha: 'abcdef1234567890',
    }));
    const notify = vi.fn();

    const snapshot = makeSnapshot({
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: {
        t1: makeTask({ id: 't1', title: '任务一', status: 'INTEGRATED' }),
        t2: makeTask({ id: 't2', title: '任务二', status: 'INTEGRATED' }),
        t3: makeTask({ id: 't3', title: '运行中任务三', status: 'RUNNING' }),
      },
      checkpoints: {
        cp1: makeCheckpoint({
          id: 'cp1',
          seq: 1,
          label: '合并任务一后快照',
          kind: 'POST_MERGE',
          taskStatuses: { t1: 'INTEGRATED' },
        }),
      },
    });

    const base = buildWorkspaceValue({ state: makeRuntimeState(snapshot), notify });
    const runtime = {
      ...base.runtime,
      previewCheckpointDiff,
      rollbackCheckpoint,
    } as unknown as typeof base.runtime;

    renderWithWorkspace(<CheckpointsDialog open={true} onOpenChange={() => undefined} />, {
      state: makeRuntimeState(snapshot),
      runtime,
      notify,
    });

    // 活跃任务警告条可见
    expect(screen.getByText(/当前存在 1 个活跃任务/)).toBeTruthy();
    expect(screen.getByText(/运行中任务三/)).toBeTruthy();

    // 点击「预览差异」展开内联 Diff
    fireEvent.click(screen.getByRole('button', { name: /预览差异/ }));
    await waitFor(() => {
      expect(previewCheckpointDiff).toHaveBeenCalledWith('r1', 'cp1');
    });
    expect(await screen.findByText(/\+export const x = 2;/)).toBeTruthy();

    // 点击「回滚至此」显示「静默停机并回滚」确认按钮
    fireEvent.click(screen.getByRole('button', { name: /回滚至此/ }));
    const quiesceBtn = screen.getByRole('button', { name: /静默停机并回滚/ });
    expect(quiesceBtn).toBeTruthy();

    fireEvent.click(quiesceBtn);
    await waitFor(() => {
      expect(rollbackCheckpoint).toHaveBeenCalledWith('r1', 'cp1', { quiesceActive: true });
    });
    expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('#5'));
    expect(notify).toHaveBeenCalledWith('success', expect.stringContaining('1 张任务卡'));
  });

  it('无活跃任务时显示「确认回滚」并以 quiesceActive: false 提交', async () => {
    const rollbackCheckpoint = vi.fn(async () => ({
      ok: true,
      runId: 'r1',
      targetCheckpointId: 'cp1',
      backupCheckpoint: makeCheckpoint({ id: 'cp-bkp', seq: 2, kind: 'PRE_ROLLBACK_BACKUP' }),
      revertedTaskIds: [],
      targetCommitSha: 'abcdef1234567890',
    }));

    const snapshot = makeSnapshot({
      projects: { p1: makeProject() },
      runs: { r1: makeRun() },
      tasks: {
        t1: makeTask({ id: 't1', title: '任务一', status: 'INTEGRATED' }),
      },
      checkpoints: {
        cp1: makeCheckpoint({ id: 'cp1', seq: 1, label: '快照一' }),
      },
    });
    const base = buildWorkspaceValue({ state: makeRuntimeState(snapshot) });
    const runtime = { ...base.runtime, rollbackCheckpoint } as unknown as typeof base.runtime;

    renderWithWorkspace(<CheckpointsDialog open={true} onOpenChange={() => undefined} />, {
      state: makeRuntimeState(snapshot),
      runtime,
    });

    expect(screen.queryByText(/当前存在 .* 个活跃任务/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /回滚至此/ }));
    fireEvent.click(screen.getByRole('button', { name: /确认回滚/ }));

    await waitFor(() => {
      expect(rollbackCheckpoint).toHaveBeenCalledWith('r1', 'cp1', { quiesceActive: false });
    });
  });

  it('严格遵守前端红线：零硬编码 #hex、零手动 dark: 覆写、零 Emoji', () => {
    const filePath = path.resolve(__dirname, 'CheckpointsDialog.tsx');
    const source = fs.readFileSync(filePath, 'utf8');
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
    expect(source).not.toMatch(/\bdark:/u);
    expect(source).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});
