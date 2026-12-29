import type { ServerEvent, SnapshotResponse } from './protocol.js';

export function createEmptySnapshot(): SnapshotResponse {
  return {
    latestSeq: 0,
    projects: {},
    strategies: {},
    customAcpProviders: {},
    apiProviders: {},
    runs: {},
    tasks: {},
    sessions: {},
    approvals: {},
    reviewCycles: {},
    checkpoints: {},
    diffComments: {},
    sharedMemories: {},
    coordinatorTurns: {},
  };
}

function filterRecord<T>(
  record: Record<string, T>,
  keep: (item: T) => boolean,
): Record<string, T> {
  const result: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (keep(value)) result[key] = value;
  }
  return result;
}

function cascadeRemoveProjections(
  snapshot: SnapshotResponse,
  scope: { runIds: Set<string>; taskIds: Set<string>; projectIds: Set<string> },
): SnapshotResponse {
  const { runIds, taskIds, projectIds } = scope;
  return {
    ...snapshot,
    runs: filterRecord(snapshot.runs, (run) => !runIds.has(run.id)),
    tasks: filterRecord(
      snapshot.tasks,
      (task) => !runIds.has(task.runId) && !taskIds.has(task.id),
    ),
    sessions: filterRecord(
      snapshot.sessions,
      (s) =>
        !runIds.has(s.runId) &&
        !(s.taskId && taskIds.has(s.taskId)) &&
        !projectIds.has(s.projectId),
    ),
    approvals: filterRecord(
      snapshot.approvals,
      (a) =>
        !runIds.has(a.runId) &&
        !(a.taskId && taskIds.has(a.taskId)) &&
        !projectIds.has(a.projectId),
    ),
    reviewCycles: filterRecord(
      snapshot.reviewCycles,
      (rc) => !runIds.has(rc.runId) && !taskIds.has(rc.taskId) && !projectIds.has(rc.projectId),
    ),
    checkpoints: filterRecord(
      snapshot.checkpoints,
      (cp) => !runIds.has(cp.runId) && !projectIds.has(cp.projectId),
    ),
    diffComments: filterRecord(
      snapshot.diffComments,
      (dc) => !runIds.has(dc.runId) && !taskIds.has(dc.taskId) && !projectIds.has(dc.projectId),
    ),
    sharedMemories: filterRecord(
      snapshot.sharedMemories,
      (m) => !projectIds.has(m.projectId),
    ),
    coordinatorTurns: filterRecord(
      snapshot.coordinatorTurns ?? {},
      (turn) => !runIds.has(turn.runId) && !projectIds.has(turn.projectId),
    ),
  };
}

/**
 * 单一真相源事件投影纯函数：将持久化服务端事件投影到快照，不修改 `latestSeq`。
 * 瞬态流帧 `agent.streamUpdate` 原样返回 `snapshot`。
 */
export function applySnapshotEvent(
  snapshot: SnapshotResponse,
  event: ServerEvent,
): SnapshotResponse {
  switch (event.type) {
    case 'project.created':
      return {
        ...snapshot,
        projects: { ...snapshot.projects, [event.payload.project.id]: event.payload.project },
      };

    case 'project.whitelistUpdated': {
      const proj = snapshot.projects[event.payload.projectId];
      if (!proj || proj.commandWhitelist.includes(event.payload.command)) return snapshot;
      return {
        ...snapshot,
        projects: {
          ...snapshot.projects,
          [proj.id]: {
            ...proj,
            commandWhitelist: [...proj.commandWhitelist, event.payload.command],
            updatedAt: event.timestamp,
          },
        },
      };
    }

    case 'run.created':
      return {
        ...snapshot,
        runs: { ...snapshot.runs, [event.payload.run.id]: event.payload.run },
      };

    case 'run.coordinatorConfigUpdated': {
      const run = snapshot.runs[event.payload.runId];
      if (!run) return snapshot;
      return {
        ...snapshot,
        runs: {
          ...snapshot.runs,
          [run.id]: {
            ...run,
            ...(event.payload.coordinatorModel !== undefined
              ? { coordinatorModel: event.payload.coordinatorModel }
              : {}),
            ...(event.payload.coordinatorEffort !== undefined
              ? { coordinatorEffort: event.payload.coordinatorEffort }
              : {}),
            updatedAt: event.timestamp,
          },
        },
      };
    }

    case 'run.statusChanged': {
      const run = snapshot.runs[event.payload.runId];
      if (!run) return snapshot;
      return {
        ...snapshot,
        runs: {
          ...snapshot.runs,
          [run.id]: { ...run, status: event.payload.toStatus, updatedAt: event.timestamp },
        },
      };
    }

    case 'run.prUpdated': {
      const run = snapshot.runs[event.payload.runId];
      if (!run) return snapshot;
      return {
        ...snapshot,
        runs: {
          ...snapshot.runs,
          [run.id]: {
            ...run,
            ...(event.payload.prNumber !== undefined ? { prNumber: event.payload.prNumber } : {}),
            ...(event.payload.prUrl !== undefined ? { prUrl: event.payload.prUrl } : {}),
            prStatus: event.payload.prStatus,
            updatedAt: event.timestamp,
          },
        },
      };
    }

    case 'task.created':
      return {
        ...snapshot,
        tasks: { ...snapshot.tasks, [event.payload.task.id]: event.payload.task },
      };

    case 'task.statusChanged': {
      const task = snapshot.tasks[event.payload.taskId];
      if (!task) return snapshot;
      const p = event.payload;
      const reset = p.resetCounters === true;
      const providerChanged = p.providerId !== undefined && p.providerId !== task.providerId;
      const nextModel =
        p.model !== undefined ? p.model : providerChanged ? undefined : task.model;
      const nextTask = {
        ...task,
        status: p.toStatus,
        providerId: p.providerId ?? task.providerId,
        ...(p.effort !== undefined ? { effort: p.effort } : {}),
        ...(p.sessionId !== undefined ? { activeSessionId: p.sessionId } : {}),
        ...(p.worktreePath !== undefined ? { worktreePath: p.worktreePath } : {}),
        ...(p.branchName !== undefined ? { branchName: p.branchName } : {}),
        ...(p.handoffPath !== undefined ? { handoffPath: p.handoffPath } : {}),
        reviewRejectCount: reset ? 0 : (p.reviewRejectCount ?? task.reviewRejectCount),
        consecutiveErrorCount: reset
          ? 0
          : (p.consecutiveErrorCount ?? task.consecutiveErrorCount),
        crashCount: reset ? 0 : (p.crashCount ?? task.crashCount),
        updatedAt: event.timestamp,
      };
      if (nextModel === undefined) {
        delete nextTask.model;
      } else {
        nextTask.model = nextModel;
      }
      if (reset) {
        delete nextTask.escalationReason;
        delete nextTask.escalationDetail;
      }
      return {
        ...snapshot,
        tasks: { ...snapshot.tasks, [task.id]: nextTask },
      };
    }

    case 'task.dependenciesUpdated': {
      const task = snapshot.tasks[event.payload.taskId];
      if (!task) return snapshot;
      return {
        ...snapshot,
        tasks: {
          ...snapshot.tasks,
          [task.id]: {
            ...task,
            dependsOn: event.payload.dependsOn,
            updatedAt: event.timestamp,
          },
        },
      };
    }

    case 'task.clarificationRequested': {
      const task = snapshot.tasks[event.payload.taskId];
      if (!task) return snapshot;
      return {
        ...snapshot,
        tasks: {
          ...snapshot.tasks,
          [task.id]: {
            ...task,
            status: 'AWAITING_CLARIFICATION',
            clarificationCount: Math.max(task.clarificationCount, event.payload.round),
            pendingClarification: {
              id: event.payload.clarificationId,
              question: event.payload.question,
              requestedAt: event.timestamp,
              escalatedToHuman: event.payload.escalatedToHuman,
              round: event.payload.round,
            },
            updatedAt: event.timestamp,
          },
        },
      };
    }

    case 'task.clarificationEscalated': {
      const task = snapshot.tasks[event.payload.taskId];
      if (!task || !task.pendingClarification) return snapshot;
      return {
        ...snapshot,
        tasks: {
          ...snapshot.tasks,
          [task.id]: {
            ...task,
            pendingClarification: {
              ...task.pendingClarification,
              escalatedToHuman: true,
            },
            updatedAt: event.timestamp,
          },
        },
      };
    }

    case 'task.clarificationAnswered': {
      const task = snapshot.tasks[event.payload.taskId];
      if (!task) return snapshot;
      const nextTask = { ...task, status: 'RUNNING' as const, updatedAt: event.timestamp };
      delete nextTask.pendingClarification;
      return {
        ...snapshot,
        tasks: { ...snapshot.tasks, [task.id]: nextTask },
      };
    }

    case 'task.escalated': {
      const task = snapshot.tasks[event.payload.taskId];
      if (!task) return snapshot;
      return {
        ...snapshot,
        tasks: {
          ...snapshot.tasks,
          [task.id]: {
            ...task,
            status: 'PAUSED_ESCALATED',
            reviewRejectCount: event.payload.reviewRejectCount,
            consecutiveErrorCount: event.payload.consecutiveErrorCount,
            crashCount: event.payload.crashCount,
            escalationReason: event.payload.reason,
            escalationDetail: event.payload.detail,
            updatedAt: event.timestamp,
          },
        },
      };
    }

    case 'approval.created':
      return {
        ...snapshot,
        approvals: { ...snapshot.approvals, [event.payload.approval.id]: event.payload.approval },
      };

    case 'approval.resolved': {
      const approval = snapshot.approvals[event.payload.approvalId];
      if (!approval) return snapshot;
      return {
        ...snapshot,
        approvals: {
          ...snapshot.approvals,
          [approval.id]: {
            ...approval,
            status: event.payload.decision === 'DENY' ? 'DENIED' : 'APPROVED',
            decision: event.payload.decision,
            ...(event.payload.note !== undefined ? { decisionNote: event.payload.note } : {}),
            decidedAt: event.payload.decidedAt,
          },
        },
      };
    }

    case 'reviewCycle.recorded':
      return {
        ...snapshot,
        reviewCycles: {
          ...snapshot.reviewCycles,
          [event.payload.reviewCycle.id]: event.payload.reviewCycle,
        },
      };

    case 'checkpoint.created':
      return {
        ...snapshot,
        checkpoints: {
          ...snapshot.checkpoints,
          [event.payload.checkpoint.id]: event.payload.checkpoint,
        },
      };

    case 'checkpoint.rolledBack': {
      const updatedTasks = { ...snapshot.tasks };
      for (const [taskId, nextStatus] of Object.entries(event.payload.restoredStatuses)) {
        const task = updatedTasks[taskId];
        if (task) {
          updatedTasks[taskId] = {
            ...task,
            status: nextStatus,
            updatedAt: event.timestamp,
          };
        }
      }
      const existingRun = snapshot.runs[event.payload.runId];
      const updatedRuns =
        existingRun && existingRun.status === 'READY_FOR_FINAL_REVIEW'
          ? {
              ...snapshot.runs,
              [existingRun.id]: {
                ...existingRun,
                status: 'ACTIVE' as const,
                updatedAt: event.timestamp,
              },
            }
          : snapshot.runs;
      return {
        ...snapshot,
        runs: updatedRuns,
        tasks: updatedTasks,
        checkpoints: {
          ...snapshot.checkpoints,
          [event.payload.backupCheckpoint.id]: event.payload.backupCheckpoint,
        },
      };
    }

    case 'project.memorySyncUpdated': {
      const proj = snapshot.projects[event.payload.projectId];
      if (!proj) return snapshot;
      return {
        ...snapshot,
        projects: {
          ...snapshot.projects,
          [proj.id]: {
            ...proj,
            syncMemoryToRepo: event.payload.syncMemoryToRepo,
            updatedAt: event.timestamp,
          },
        },
      };
    }

    case 'project.integrationsUpdated': {
      const proj = snapshot.projects[event.payload.projectId];
      if (!proj) return snapshot;
      const updated = { ...proj, updatedAt: event.timestamp };
      if (event.payload.githubRepo !== undefined) {
        if (event.payload.githubRepo === null || event.payload.githubRepo === '') {
          delete updated.githubRepo;
        } else {
          updated.githubRepo = event.payload.githubRepo;
        }
      }
      if (event.payload.linearTeamId !== undefined) {
        if (event.payload.linearTeamId === null || event.payload.linearTeamId === '') {
          delete updated.linearTeamId;
        } else {
          updated.linearTeamId = event.payload.linearTeamId;
        }
      }
      if (event.payload.autoWritebackLinear !== undefined) {
        updated.autoWritebackLinear = event.payload.autoWritebackLinear;
      }
      return {
        ...snapshot,
        projects: { ...snapshot.projects, [proj.id]: updated },
      };
    }

    case 'diffComment.added':
      return {
        ...snapshot,
        diffComments: {
          ...snapshot.diffComments,
          [event.payload.comment.id]: event.payload.comment,
        },
      };

    case 'diffComment.removed': {
      if (!(event.payload.commentId in snapshot.diffComments)) return snapshot;
      const updated = { ...snapshot.diffComments };
      delete updated[event.payload.commentId];
      return {
        ...snapshot,
        diffComments: updated,
      };
    }

    case 'diffComment.dispatched': {
      let changed = false;
      const updated = { ...snapshot.diffComments };
      for (const id of event.payload.commentIds) {
        const c = updated[id];
        if (c && c.status !== 'DISPATCHED') {
          updated[id] = { ...c, status: 'DISPATCHED', updatedAt: event.timestamp };
          changed = true;
        }
      }
      return changed ? { ...snapshot, diffComments: updated } : snapshot;
    }

    case 'project.archived': {
      const proj = snapshot.projects[event.payload.projectId];
      if (!proj) return snapshot;
      const updated = { ...proj, updatedAt: event.timestamp };
      if (event.payload.archivedAt) {
        updated.archivedAt = event.payload.archivedAt;
      } else {
        delete updated.archivedAt;
      }
      return {
        ...snapshot,
        projects: { ...snapshot.projects, [proj.id]: updated },
      };
    }

    case 'run.archived': {
      const run = snapshot.runs[event.payload.runId];
      if (!run) return snapshot;
      const updated = { ...run, updatedAt: event.timestamp };
      if (event.payload.archivedAt) {
        updated.archivedAt = event.payload.archivedAt;
      } else {
        delete updated.archivedAt;
      }
      return {
        ...snapshot,
        runs: { ...snapshot.runs, [run.id]: updated },
      };
    }

    case 'run.deleted': {
      const { runId } = event.payload;
      const deletedTaskIds = new Set(event.payload.deletedTaskIds);
      for (const task of Object.values(snapshot.tasks)) {
        if (task.runId === runId) deletedTaskIds.add(task.id);
      }
      return cascadeRemoveProjections(snapshot, {
        runIds: new Set([runId]),
        taskIds: deletedTaskIds,
        projectIds: new Set(),
      });
    }

    case 'project.deleted': {
      const { projectId, deletedRunIds } = event.payload;
      const runIds = new Set(deletedRunIds);
      const taskIds = new Set(event.payload.deletedTaskIds);
      for (const run of Object.values(snapshot.runs)) {
        if (run.projectId === projectId) runIds.add(run.id);
      }
      for (const task of Object.values(snapshot.tasks)) {
        if (task.projectId === projectId || runIds.has(task.runId)) taskIds.add(task.id);
      }
      const projects = { ...snapshot.projects };
      delete projects[projectId];
      return {
        ...cascadeRemoveProjections(snapshot, {
          runIds,
          taskIds,
          projectIds: new Set([projectId]),
        }),
        projects,
      };
    }

    case 'coordinator.turnStarted':
    case 'coordinator.turnFinished':
      return {
        ...snapshot,
        coordinatorTurns: {
          ...(snapshot.coordinatorTurns ?? {}),
          [event.payload.turn.id]: event.payload.turn,
        },
      };

    case 'strategy.created':
    case 'strategy.updated': {
      const incoming = event.payload.strategy;
      const nextStrategies = { ...(snapshot.strategies ?? {}) };
      if (incoming.isDefault) {
        for (const [id, existing] of Object.entries(nextStrategies)) {
          if (id !== incoming.id && existing.isDefault) {
            nextStrategies[id] = {
              ...existing,
              isDefault: false,
              updatedAt: event.timestamp,
            };
          }
        }
      }
      nextStrategies[incoming.id] = incoming;
      return {
        ...snapshot,
        strategies: nextStrategies,
      };
    }

    case 'strategy.deleted': {
      const nextStrategies = { ...(snapshot.strategies ?? {}) };
      delete nextStrategies[event.payload.strategyId];
      if (event.payload.promotedDefaultId) {
        const promoted = nextStrategies[event.payload.promotedDefaultId];
        if (promoted) {
          nextStrategies[promoted.id] = {
            ...promoted,
            isDefault: true,
            updatedAt: event.timestamp,
          };
        }
      }
      return {
        ...snapshot,
        strategies: nextStrategies,
      };
    }

    case 'strategy.defaultChanged': {
      const currentStrategies = snapshot.strategies ?? {};
      const targetId = event.payload.strategyId;
      if (!currentStrategies[targetId]) return snapshot;
      const nextStrategies: NonNullable<SnapshotResponse['strategies']> = {};
      for (const [id, existing] of Object.entries(currentStrategies)) {
        const shouldBeDefault = id === targetId;
        nextStrategies[id] =
          existing.isDefault === shouldBeDefault
            ? existing
            : {
                ...existing,
                isDefault: shouldBeDefault,
                updatedAt: event.timestamp,
              };
      }
      return {
        ...snapshot,
        strategies: nextStrategies,
      };
    }

    case 'project.configUpdated': {
      const proj = snapshot.projects[event.payload.projectId];
      if (!proj) return snapshot;
      const updated = { ...proj, updatedAt: event.timestamp };
      if (event.payload.strategyId !== undefined) {
        if (event.payload.strategyId === null) {
          delete updated.strategyId;
        } else {
          updated.strategyId = event.payload.strategyId;
        }
      }
      if (event.payload.verifyCommands !== undefined) {
        updated.verifyCommands = [...event.payload.verifyCommands];
      }
      return {
        ...snapshot,
        projects: { ...snapshot.projects, [proj.id]: updated },
      };
    }

    case 'provider.customAcp.upserted': {
      const provider = event.payload.provider;
      return {
        ...snapshot,
        customAcpProviders: {
          ...(snapshot.customAcpProviders ?? {}),
          [provider.id]: provider,
        },
      };
    }

    case 'provider.customAcp.deleted': {
      const nextProviders = { ...(snapshot.customAcpProviders ?? {}) };
      delete nextProviders[event.payload.providerId];
      return {
        ...snapshot,
        customAcpProviders: nextProviders,
      };
    }

    case 'provider.api.upserted': {
      const provider = event.payload.provider;
      return {
        ...snapshot,
        apiProviders: {
          ...(snapshot.apiProviders ?? {}),
          [provider.id]: provider,
        },
      };
    }

    case 'provider.api.deleted': {
      const nextProviders = { ...(snapshot.apiProviders ?? {}) };
      delete nextProviders[event.payload.providerId];
      return {
        ...snapshot,
        apiProviders: nextProviders,
      };
    }

    case 'agent.streamUpdate':
      return snapshot;
  }
}
