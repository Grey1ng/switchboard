import { describe, expect, it, vi } from 'vitest';
import type { Run } from '@switchboard/contracts';
import {
  COLLAPSED_PROJECTS_STORAGE_KEY,
  DEFAULT_VISIBLE_RUNS_PER_PROJECT,
  classifyRunForTree,
  computeVisibleRunsForProject,
  formatCompactRelativeTime,
  readCollapsedProjectIds,
  sortRunsForProject,
  writeCollapsedProjectIds,
} from './sidebar-tree';

function makeRun(id: string, updatedAt: string, status: Run['status'] = 'ACTIVE'): Run {
  return {
    id,
    projectId: 'p1',
    title: `对话 ${id}`,
    goal: '',
    mode: 'multi',
    status,
    baseBranch: 'main',
    integrationBranch: `collab/${id}`,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe('sidebar-tree 纯逻辑辅助模块', () => {
  it('导出默认条数与 localStorage 键常量', () => {
    expect(DEFAULT_VISIBLE_RUNS_PER_PROJECT).toBe(5);
    expect(COLLAPSED_PROJECTS_STORAGE_KEY).toBe('switchboard.sidebar.collapsedProjects');
  });

  it('formatCompactRelativeTime 覆盖刚刚/未来容错/分钟/小时/天/MM/DD 与非法日期', () => {
    const now = Date.parse('2026-12-30T12:00:00.000Z');
    expect(formatCompactRelativeTime('2026-12-30T11:59:01.000Z', now)).toBe('刚刚');
    expect(formatCompactRelativeTime('2026-12-30T11:59:59.000Z', now)).toBe('刚刚');
    expect(formatCompactRelativeTime('2026-12-30T12:05:00.000Z', now)).toBe('刚刚');
    expect(formatCompactRelativeTime('2026-12-30T11:59:00.000Z', now)).toBe('1m');
    expect(formatCompactRelativeTime('2026-12-30T11:01:00.000Z', now)).toBe('59m');
    expect(formatCompactRelativeTime('2026-12-30T11:00:00.000Z', now)).toBe('1h');
    expect(formatCompactRelativeTime('2026-12-29T13:00:00.000Z', now)).toBe('23h');
    expect(formatCompactRelativeTime('2026-12-29T12:00:00.000Z', now)).toBe('1d');
    expect(formatCompactRelativeTime('2026-12-01T12:00:00.000Z', now)).toBe('29d');
    const oldIso = '2026-11-20T08:30:00.000Z';
    const oldDate = new Date(oldIso);
    const mm = String(oldDate.getMonth() + 1).padStart(2, '0');
    const dd = String(oldDate.getDate()).padStart(2, '0');
    expect(formatCompactRelativeTime(oldIso, now)).toBe(`${mm}/${dd}`);
    expect(formatCompactRelativeTime('not-a-date', now)).toBe('');
    expect(formatCompactRelativeTime('', now)).toBe('');
  });

  it('classifyRunForTree 区分 danger / accent / running / history / idle 并输出中文提示', () => {
    const base = makeRun('r1', '2026-12-30T11:00:00.000Z');
    const approval = { id: 'a1', runId: 'r1' } as never;
    const escalated = { id: 't9', runId: 'r1' } as never;

    const danger = classifyRunForTree(base, [approval], [escalated], true);
    expect(danger.tone).toBe('danger');
    expect(danger.attentionPriority).toBeGreaterThan(0);
    expect(danger.isHistory).toBe(false);
    expect(danger.tooltip).toContain('需介入');

    const accentApproval = classifyRunForTree(base, [approval], [], true);
    expect(accentApproval.tone).toBe('accent');
    expect(accentApproval.attentionPriority).toBeGreaterThan(0);
    expect(accentApproval.tooltip).toContain('待确认');

    const accentReview = classifyRunForTree(
      { ...base, status: 'READY_FOR_FINAL_REVIEW' },
      [],
      [],
      false,
    );
    expect(accentReview.tone).toBe('accent');
    expect(accentReview.tooltip).toContain('待验收');

    const running = classifyRunForTree(base, [], [], true);
    expect(running.tone).toBe('running');
    expect(running.attentionPriority).toBe(0);
    expect(running.tooltip).toContain('执行中');

    for (const status of ['MERGED', 'DONE', 'PR_OPEN'] as const) {
      const history = classifyRunForTree({ ...base, status }, [], [], false);
      expect(history.tone).toBe('history');
      expect(history.isHistory).toBe(true);
      expect(history.attentionPriority).toBe(0);
    }

    const idle = classifyRunForTree(base, [], [], false);
    expect(idle.tone).toBe('idle');
    expect(idle.isHistory).toBe(false);
    expect(idle.attentionPriority).toBe(0);
  });

  it('sortRunsForProject 将 danger/accent 置顶，其余按 updatedAt 降序且不修改入参', () => {
    const runs = [
      makeRun('normal-new', '2026-12-30T11:50:00.000Z'),
      makeRun('accent', '2026-12-30T10:00:00.000Z', 'READY_FOR_FINAL_REVIEW'),
      makeRun('old', '2026-12-28T10:00:00.000Z', 'MERGED'),
      makeRun('danger', '2026-12-29T10:00:00.000Z'),
      makeRun('normal-mid', '2026-12-30T11:20:00.000Z'),
    ];
    const snapshotOrder = runs.map((r) => r.id);
    const metaByRunId = new Map(
      runs.map((run) => [
        run.id,
        classifyRunForTree(
          run,
          run.id === 'accent' ? [{ id: 'a2', runId: 'accent' } as never] : [],
          run.id === 'danger' ? [{ id: 't1', runId: 'danger' } as never] : [],
          false,
        ),
      ]),
    );

    const sorted = sortRunsForProject(runs, metaByRunId);
    expect(sorted.map((r) => r.id)).toEqual([
      'danger',
      'accent',
      'normal-new',
      'normal-mid',
      'old',
    ]);
    expect(runs.map((r) => r.id)).toEqual(snapshotOrder);
  });

  it('computeVisibleRunsForProject 默认截断前 5 条、手动展开返回全部、选中超出项强制可见', () => {
    const runs = Array.from({ length: 7 }, (_, i) =>
      makeRun(`r${i + 1}`, `2026-12-30T11:0${i}:00.000Z`),
    );
    const collapsed = computeVisibleRunsForProject(runs, false, 'r1');
    expect(collapsed.visible.map((r) => r.id)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    expect(collapsed.hiddenCount).toBe(2);
    expect(collapsed.autoExpandedForSelection).toBe(false);

    const expanded = computeVisibleRunsForProject(runs, true, 'r1');
    expect(expanded.visible).toHaveLength(7);
    expect(expanded.hiddenCount).toBe(0);
    expect(expanded.autoExpandedForSelection).toBe(false);

    const autoSix = computeVisibleRunsForProject(runs, false, 'r6');
    expect(autoSix.visible).toHaveLength(7);
    expect(autoSix.autoExpandedForSelection).toBe(true);
    expect(autoSix.hiddenCount).toBe(0);

    const autoSeven = computeVisibleRunsForProject(runs, false, 'r7');
    expect(autoSeven.visible).toHaveLength(7);
    expect(autoSeven.autoExpandedForSelection).toBe(true);
    expect(autoSeven.hiddenCount).toBe(0);

    const shortList = computeVisibleRunsForProject(runs.slice(0, 3), false, 'r2');
    expect(shortList.visible).toHaveLength(3);
    expect(shortList.hiddenCount).toBe(0);
    expect(shortList.autoExpandedForSelection).toBe(false);
  });

  it('readCollapsedProjectIds / writeCollapsedProjectIds 正常读写往返且损坏输入安全回退', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: vi.fn((key: string) => store.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        store.set(key, value);
      }),
    };
    writeCollapsedProjectIds(['p1', 'p2'], storage);
    expect(storage.setItem).toHaveBeenCalledWith(
      COLLAPSED_PROJECTS_STORAGE_KEY,
      JSON.stringify(['p1', 'p2']),
    );
    expect(Array.from(readCollapsedProjectIds(storage))).toEqual(['p1', 'p2']);

    store.set(COLLAPSED_PROJECTS_STORAGE_KEY, '{broken json');
    expect(readCollapsedProjectIds(storage).size).toBe(0);
    store.set(COLLAPSED_PROJECTS_STORAGE_KEY, '{"not":"array"}');
    expect(readCollapsedProjectIds(storage).size).toBe(0);
    store.set(COLLAPSED_PROJECTS_STORAGE_KEY, '["p1", 42]');
    expect(Array.from(readCollapsedProjectIds(storage))).toEqual(['p1']);

    const throwingStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(() => readCollapsedProjectIds(throwingStorage)).not.toThrow();
    expect(readCollapsedProjectIds(throwingStorage).size).toBe(0);
    expect(() => writeCollapsedProjectIds(['p1'], throwingStorage)).not.toThrow();
    expect(readCollapsedProjectIds(null).size).toBe(0);
  });
});
