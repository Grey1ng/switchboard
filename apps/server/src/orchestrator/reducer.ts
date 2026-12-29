import crypto from 'node:crypto';
import {
  CLI_PROVIDER_IDS,
  isApiProviderId,
  isCoordinatorCapableProvider,
  isCustomAcpProviderId,
  resolveEffectiveProject,
  type ApiProviderChannel,
  type ApiProviderId,
  type ApiProviderModel,
  type ApprovalRequest,
  type Checkpoint,
  type CliProviderId,
  type ClientCommand,
  type CollaborationStrategy,
  type CoordinatorTurn,
  type CustomAcpProvider,
  type CustomAcpProviderId,
  type Project,
  type ReasoningEffort,
  type ReviewCycle,
  type RoleBindings,
  type Run,
  type TaskCard,
  type TaskStatus,
} from '@switchboard/contracts';
import {
  CommandRejectedError,
  type OrchestratorState,
  type OutboxEffect,
  type ReduceContext,
  type ReduceResult,
  type UnsequencedServerEvent,
} from './types.js';

function defaultContext(): ReduceContext {
  return {
    now: new Date().toISOString(),
    nextId: () => crypto.randomUUID(),
  };
}

function slugify(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return cleaned || 'run';
}

function requireProject(state: OrchestratorState, projectId: string): Project {
  const project = state.projects[projectId];
  if (!project) {
    throw new CommandRejectedError(`Project not found: ${projectId}`, 'PROJECT_NOT_FOUND');
  }
  return project;
}

function requireEffectiveProject(state: OrchestratorState, projectId: string): Project {
  return resolveEffectiveProject(requireProject(state, projectId), state.strategies);
}

function requireStrategy(
  state: OrchestratorState,
  strategyId: string,
): CollaborationStrategy {
  const strategy = state.strategies[strategyId];
  if (!strategy) {
    throw new CommandRejectedError(`Strategy not found: ${strategyId}`, 'STRATEGY_NOT_FOUND');
  }
  return strategy;
}

function normalizeStrategyProviders(
  coordinatorProvider: CliProviderId,
  availableProviders: CliProviderId[],
): CliProviderId[] {
  const deduped = [...new Set(availableProviders)];
  if (!deduped.includes(coordinatorProvider)) {
    return [coordinatorProvider, ...deduped];
  }
  return deduped;
}

function normalizeStrategyAllowedModels(
  input: Record<string, string[]> | null | undefined,
): Record<string, string[]> | undefined {
  if (!input) return undefined;
  const cleaned: Record<string, string[]> = {};
  for (const [providerId, models] of Object.entries(input)) {
    if (providerId === 'trae') continue;
    const unique = [...new Set(models.map((m) => m.trim()).filter((m) => m.length > 0))];
    if (unique.length > 0) {
      cleaned[providerId] = unique;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function requireRun(state: OrchestratorState, runId: string): Run {
  const run = state.runs[runId];
  if (!run) {
    throw new CommandRejectedError(`Run not found: ${runId}`, 'RUN_NOT_FOUND');
  }
  return run;
}

function requireTask(state: OrchestratorState, taskId: string): TaskCard {
  const task = state.tasks[taskId];
  if (!task) {
    throw new CommandRejectedError(`Task not found: ${taskId}`, 'TASK_NOT_FOUND');
  }
  return task;
}

function assertNoDagCycle(runTasks: TaskCard[]): void {
  const byId = new Map(runTasks.map((t) => [t.id, t]));
  const stateMap = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=visited

  const dfs = (id: string) => {
    const visit = stateMap.get(id) ?? 0;
    if (visit === 1) {
      throw new CommandRejectedError(`Cyclic dependency detected involving task ${id}`, 'DAG_CYCLE');
    }
    if (visit === 2) return;
    stateMap.set(id, 1);
    const task = byId.get(id);
    if (task) {
      for (const depId of task.dependsOn) {
        if (!byId.has(depId)) {
          throw new CommandRejectedError(
            `Task ${id} depends on unknown task ${depId}`,
            'UNKNOWN_DEPENDENCY',
          );
        }
        dfs(depId);
      }
    }
    stateMap.set(id, 2);
  };

  for (const task of runTasks) {
    dfs(task.id);
  }
}

function assertModelAllowed(
  project: Project,
  providerId: CliProviderId,
  model: string | undefined,
  extraAllowed?: string[],
): void {
  if (!model) return;
  const allowedList = project.allowedModelsByProvider?.[providerId];
  if (!allowedList || allowedList.length === 0) return;
  if (allowedList.includes(model)) return;
  if (extraAllowed && extraAllowed.includes(model)) return;
  throw new CommandRejectedError(
    `Model "${model}" is not allowed for provider "${providerId}". Allowed models: [${allowedList.join(', ')}]`,
    'MODEL_NOT_ALLOWED',
  );
}

function nextCoordinatorTurnSeq(state: OrchestratorState, runId: string): number {
  let maxSeq = 0;
  for (const turn of Object.values(state.coordinatorTurns ?? {})) {
    if (turn.runId === runId && turn.seqNumber > maxSeq) {
      maxSeq = turn.seqNumber;
    }
  }
  return maxSeq + 1;
}

const ARCHIVE_BLOCKING_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'DISPATCHED',
  'RUNNING',
  'VERIFYING',
  'IN_REVIEW',
  'MERGING',
  'CONFLICT_RESOLVING',
]);

function assertNoActiveTasksForArchive(tasks: TaskCard[], message: string): void {
  const active = tasks.filter((task) => ARCHIVE_BLOCKING_TASK_STATUSES.has(task.status));
  if (active.length > 0) {
    throw new CommandRejectedError(message, 'ACTIVE_TASKS_RUNNING');
  }
}

export function reduceCommand(
  state: OrchestratorState,
  command: ClientCommand,
  ctx: ReduceContext = defaultContext(),
): ReduceResult {
  const events: UnsequencedServerEvent[] = [];
  const outboxEffects: OutboxEffect[] = [];

  const nextEventId = () => ctx.nextId();

  switch (command.type) {
    case 'project.create': {
      const id = command.payload.id ?? ctx.nextId();
      if (state.projects[id]) {
        throw new CommandRejectedError(`Project already exists: ${id}`, 'DUPLICATE_PROJECT');
      }
      const boundStrategy = command.payload.strategyId
        ? requireStrategy(state, command.payload.strategyId)
        : undefined;
      const inputBindings = command.payload.roleBindings ?? {};
      const coordinatorProvider: CliProviderId = boundStrategy
        ? boundStrategy.coordinatorProvider
        : (command.payload.coordinatorProvider ??
          inputBindings.COORDINATOR?.providerId ??
          'agy');
      const coordinatorModel = boundStrategy
        ? boundStrategy.coordinatorModel
        : (command.payload.coordinatorModel ?? inputBindings.COORDINATOR?.model);
      const coordinatorEffort: ReasoningEffort | undefined = boundStrategy
        ? boundStrategy.coordinatorEffort
        : (command.payload.coordinatorEffort ?? inputBindings.COORDINATOR?.effort);
      const availableProviders: CliProviderId[] = boundStrategy
        ? normalizeStrategyProviders(
            boundStrategy.coordinatorProvider,
            boundStrategy.availableProviders,
          )
        : command.payload.availableProviders && command.payload.availableProviders.length > 0
          ? [...new Set(command.payload.availableProviders)]
          : [...CLI_PROVIDER_IDS];
      const allowedModelsByProvider = boundStrategy
        ? boundStrategy.allowedModelsByProvider
        : command.payload.allowedModelsByProvider
          ? Object.fromEntries(
              Object.entries(command.payload.allowedModelsByProvider).map(([k, list]) => [
                k,
                [...new Set(list)],
              ]),
            )
          : undefined;
      const defaultWorkerProvider: CliProviderId = availableProviders[0] ?? coordinatorProvider;
      const roleBindings: RoleBindings = {
        COORDINATOR: {
          providerId: coordinatorProvider,
          ...(coordinatorModel ? { model: coordinatorModel } : {}),
          ...(coordinatorEffort ? { effort: coordinatorEffort } : {}),
        },
        WORKER: boundStrategy
          ? { providerId: defaultWorkerProvider }
          : (inputBindings.WORKER ?? { providerId: defaultWorkerProvider }),
        REVIEWER: boundStrategy
          ? { providerId: coordinatorProvider }
          : (inputBindings.REVIEWER ?? { providerId: coordinatorProvider }),
        ...(inputBindings.CONFLICT_RESOLVER
          ? { CONFLICT_RESOLVER: inputBindings.CONFLICT_RESOLVER }
          : {}),
      };
      const project: Project = {
        id,
        name: command.payload.name,
        repoPath: command.payload.repoPath,
        defaultBaseBranch: command.payload.defaultBaseBranch,
        verifyCommands: command.payload.verifyCommands,
        ...(boundStrategy ? { strategyId: boundStrategy.id } : {}),
        coordinatorProvider,
        ...(coordinatorModel ? { coordinatorModel } : {}),
        ...(coordinatorEffort ? { coordinatorEffort } : {}),
        availableProviders,
        ...(allowedModelsByProvider ? { allowedModelsByProvider } : {}),
        autoApprovePlan: boundStrategy
          ? boundStrategy.autoApprovePlan
          : (command.payload.autoApprovePlan ?? false),
        roleBindings,
        syncMemoryToRepo: command.payload.syncMemoryToRepo,
        permissionMode: boundStrategy
          ? boundStrategy.permissionMode
          : command.payload.permissionMode,
        commandWhitelist: command.payload.commandWhitelist,
        maxReviewRejects: command.payload.maxReviewRejects,
        maxConsecutiveErrors: command.payload.maxConsecutiveErrors,
        maxProcessCrashes: command.payload.maxProcessCrashes,
        silentTimeoutMinutes: command.payload.silentTimeoutMinutes,
        maxClarificationRounds: command.payload.maxClarificationRounds,
        githubRepo: command.payload.githubRepo,
        linearTeamId: command.payload.linearTeamId,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: project.id,
        type: 'project.created',
        payload: { project },
      });
      return { events, outboxEffects };
    }

    case 'run.create': {
      const project = requireEffectiveProject(state, command.payload.projectId);
      const id = command.payload.id ?? ctx.nextId();
      if (state.runs[id]) {
        throw new CommandRejectedError(`Run already exists: ${id}`, 'DUPLICATE_RUN');
      }
      const shortId = id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || 'run';
      const integrationBranch =
        command.payload.mode === 'multi'
          ? (command.payload.integrationBranch ?? `collab/${shortId}-${slugify(command.payload.title)}`)
          : undefined;
      const coordinatorModel =
        command.payload.coordinatorModel ??
        project.coordinatorModel ??
        project.roleBindings.COORDINATOR?.model;
      const coordinatorEffort =
        command.payload.coordinatorEffort ??
        project.coordinatorEffort ??
        project.roleBindings.COORDINATOR?.effort;
      const run: Run = {
        id,
        projectId: project.id,
        title: command.payload.title,
        goal: command.payload.goal,
        mode: command.payload.mode,
        status: 'ACTIVE',
        baseBranch: command.payload.baseBranch ?? project.defaultBaseBranch,
        integrationBranch,
        ...(coordinatorModel ? { coordinatorModel } : {}),
        ...(coordinatorEffort ? { coordinatorEffort } : {}),
        sourceIssueRef: command.payload.sourceIssueRef,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: project.id,
        runId: run.id,
        type: 'run.created',
        payload: { run },
      });
      return { events, outboxEffects };
    }

    case 'run.updateCoordinatorConfig': {
      const run = requireRun(state, command.payload.runId);
      const project = requireEffectiveProject(state, run.projectId);
      if (run.status === 'DONE' || run.status === 'MERGED') {
        throw new CommandRejectedError(
          `Cannot update coordinator config on completed run ${run.id} (${run.status})`,
          'RUN_CLOSED',
        );
      }
      if (!command.payload.coordinatorModel && !command.payload.coordinatorEffort) {
        throw new CommandRejectedError(
          'At least one of coordinatorModel or coordinatorEffort must be provided',
          'INVALID_ARGS',
        );
      }
      const coordProvider: CliProviderId =
        project.coordinatorProvider ?? project.roleBindings.COORDINATOR?.providerId ?? 'agy';
      const extraAllowed = [
        project.coordinatorModel,
        project.roleBindings.COORDINATOR?.model,
      ].filter((m): m is string => Boolean(m));
      assertModelAllowed(project, coordProvider, command.payload.coordinatorModel, extraAllowed);
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'run.coordinatorConfigUpdated',
        payload: {
          runId: run.id,
          ...(command.payload.coordinatorModel
            ? { coordinatorModel: command.payload.coordinatorModel }
            : {}),
          ...(command.payload.coordinatorEffort
            ? { coordinatorEffort: command.payload.coordinatorEffort }
            : {}),
        },
      });
      return { events, outboxEffects };
    }

    case 'task.createDraft': {
      const run = requireRun(state, command.payload.runId);
      const project = requireEffectiveProject(state, run.projectId);
      if (run.status === 'DONE' || run.status === 'MERGED') {
        throw new CommandRejectedError(
          `Cannot add draft tasks to completed run ${run.id} (${run.status})`,
          'RUN_CLOSED',
        );
      }
      const allowedProviders =
        project.availableProviders && project.availableProviders.length > 0
          ? project.availableProviders
          : null;
      const createdTasks: TaskCard[] = [];
      const createdIds = new Set<string>();
      for (const draft of command.payload.tasks) {
        if (allowedProviders && !allowedProviders.includes(draft.providerId)) {
          throw new CommandRejectedError(
            `Provider "${draft.providerId}" is not in project availableProviders [${allowedProviders.join(', ')}]`,
            'PROVIDER_NOT_AVAILABLE',
          );
        }
        assertModelAllowed(project, draft.providerId, draft.model);
        const id = draft.id ?? ctx.nextId();
        if (state.tasks[id] || createdIds.has(id)) {
          throw new CommandRejectedError(`Task already exists: ${id}`, 'DUPLICATE_TASK');
        }
        createdIds.add(id);
        const task: TaskCard = {
          id,
          projectId: run.projectId,
          runId: run.id,
          title: draft.title,
          spec: draft.spec,
          role: draft.role,
          status: 'DRAFT',
          dependsOn: draft.dependsOn,
          providerId: draft.providerId,
          routingReason: draft.routingReason,
          model: draft.model,
          ...(draft.effort ? { effort: draft.effort } : {}),
          permissionModeOverride: draft.permissionModeOverride,
          reviewRejectCount: 0,
          consecutiveErrorCount: 0,
          crashCount: 0,
          clarificationCount: 0,
          sourceIssueRef: draft.sourceIssueRef,
          createdAt: ctx.now,
          updatedAt: ctx.now,
        };
        createdTasks.push(task);
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: run.projectId,
          runId: run.id,
          taskId: task.id,
          type: 'task.created',
          payload: { task },
        });
      }

      if (project.autoApprovePlan === true) {
        const existingRunTasks = Object.values(state.tasks).filter((t) => t.runId === run.id);
        const combinedRunTasks = [...existingRunTasks, ...createdTasks];
        assertNoDagCycle(combinedRunTasks);

        const taskMap = new Map(combinedRunTasks.map((t) => [t.id, t]));
        for (const task of createdTasks) {
          const hasUnresolvedDep = task.dependsOn.some((depId) => {
            const dep = taskMap.get(depId);
            return !dep || dep.status !== 'INTEGRATED';
          });
          const toStatus: TaskStatus = hasUnresolvedDep ? 'BLOCKED' : 'READY';
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            type: 'task.statusChanged',
            payload: {
              taskId: task.id,
              fromStatus: 'DRAFT',
              toStatus,
              reason: hasUnresolvedDep
                ? 'Auto-approved plan; waiting on upstream dependencies'
                : 'Auto-approved plan; ready for dispatch',
            },
          });
          if (toStatus === 'READY') {
            outboxEffects.push({
              type: 'DISPATCH_WORKER',
              dedupeKey: `dispatch:${task.id}:plan:${state.latestSeq + events.length}`,
              projectId: task.projectId,
              runId: task.runId,
              taskId: task.id,
              reason: 'PLAN_APPROVED',
            });
          }
        }
      }

      return { events, outboxEffects };
    }

    case 'plan.approve': {
      const run = requireRun(state, command.payload.runId);
      const runTasks = Object.values(state.tasks).filter((t) => t.runId === run.id);
      assertNoDagCycle(runTasks);

      const filterIds = command.payload.taskIds ? new Set(command.payload.taskIds) : null;
      const draftTasks = runTasks.filter(
        (t) => t.status === 'DRAFT' && (!filterIds || filterIds.has(t.id)),
      );
      if (draftTasks.length === 0) {
        throw new CommandRejectedError(`No DRAFT tasks to approve in run ${run.id}`, 'NO_DRAFT_TASKS');
      }

      for (const task of draftTasks) {
        const hasUnresolvedDep = task.dependsOn.some((depId) => {
          const dep = state.tasks[depId];
          return !dep || dep.status !== 'INTEGRATED';
        });
        const toStatus: TaskStatus = hasUnresolvedDep ? 'BLOCKED' : 'READY';
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.statusChanged',
          payload: {
            taskId: task.id,
            fromStatus: 'DRAFT',
            toStatus,
            reason: hasUnresolvedDep
              ? 'Plan approved; waiting on upstream dependencies'
              : 'Plan approved; ready for dispatch',
          },
        });
        if (toStatus === 'READY') {
          outboxEffects.push({
            type: 'DISPATCH_WORKER',
            dedupeKey: `dispatch:${task.id}:plan:${state.latestSeq + events.length}`,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            reason: 'PLAN_APPROVED',
          });
        }
      }
      return { events, outboxEffects };
    }

    case 'task.dispatch': {
      const task = requireTask(state, command.payload.taskId);
      if (
        task.status !== 'READY' &&
        task.status !== 'CHANGES_REQUESTED' &&
        task.status !== 'CONFLICT_RESOLVING'
      ) {
        throw new CommandRejectedError(
          `Cannot dispatch task ${task.id} from status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }
      const toStatus: TaskStatus =
        task.status === 'CONFLICT_RESOLVING' ? 'CONFLICT_RESOLVING' : 'DISPATCHED';
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.statusChanged',
        payload: {
          taskId: task.id,
          fromStatus: task.status,
          toStatus,
          sessionId: command.payload.sessionId,
          worktreePath: command.payload.worktreePath,
          branchName: command.payload.branchName,
          ...(task.status === 'CONFLICT_RESOLVING'
            ? { reason: 'Conflict resolver session bound to isolated worktree' }
            : {}),
        },
      });
      return { events, outboxEffects };
    }

    case 'task.markRunning': {
      const task = requireTask(state, command.payload.taskId);
      if (
        task.status !== 'DISPATCHED' &&
        task.status !== 'READY' &&
        task.status !== 'CHANGES_REQUESTED'
      ) {
        throw new CommandRejectedError(
          `Cannot mark task ${task.id} RUNNING from ${task.status}`,
          'INVALID_TRANSITION',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.statusChanged',
        payload: {
          taskId: task.id,
          fromStatus: task.status,
          toStatus: 'RUNNING',
          sessionId: command.payload.sessionId,
        },
      });
      return { events, outboxEffects };
    }

    case 'task.submitHandoff': {
      const task = requireTask(state, command.payload.taskId);
      if (task.status !== 'RUNNING') {
        throw new CommandRejectedError(
          `Cannot submit handoff for task ${task.id} from status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.statusChanged',
        payload: {
          taskId: task.id,
          fromStatus: 'RUNNING',
          toStatus: 'VERIFYING',
          handoffPath: command.payload.handoffPath,
          reason: command.payload.summary ?? 'Worker submitted handoff',
        },
      });
      outboxEffects.push({
        type: 'RUN_VERIFICATION',
        dedupeKey: `verify:${task.id}:${state.latestSeq + events.length}`,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        handoffPath: command.payload.handoffPath,
      });
      return { events, outboxEffects };
    }

    case 'task.verificationCompleted': {
      const task = requireTask(state, command.payload.taskId);
      const project = requireEffectiveProject(state, task.projectId);
      if (task.status !== 'VERIFYING') {
        throw new CommandRejectedError(
          `Cannot record verification for task ${task.id} in status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }
      if (command.payload.passed) {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.statusChanged',
          payload: {
            taskId: task.id,
            fromStatus: 'VERIFYING',
            toStatus: 'IN_REVIEW',
            consecutiveErrorCount: 0,
            reason: command.payload.summary ?? 'Verification passed',
          },
        });
        outboxEffects.push({
          type: 'DISPATCH_REVIEWER',
          dedupeKey: `review:${task.id}:${state.latestSeq + events.length}`,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
        });
      } else {
        const nextErrCount = task.consecutiveErrorCount + 1;
        if (nextErrCount >= project.maxConsecutiveErrors) {
          const detail =
            command.payload.summary ??
            `Verification failed ${nextErrCount} consecutive times (exitCode=${command.payload.exitCode})`;
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            type: 'task.escalated',
            payload: {
              taskId: task.id,
              fromStatus: 'VERIFYING',
              reason: 'CONSECUTIVE_ERROR_LIMIT',
              detail,
              reviewRejectCount: task.reviewRejectCount,
              consecutiveErrorCount: nextErrCount,
              crashCount: task.crashCount,
            },
          });
          outboxEffects.push({
            type: 'NOTIFY_ESCALATION',
            dedupeKey: `escalate:${task.id}:err:${nextErrCount}`,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            reason: 'CONSECUTIVE_ERROR_LIMIT',
            detail,
          });
        } else {
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            type: 'task.statusChanged',
            payload: {
              taskId: task.id,
              fromStatus: 'VERIFYING',
              toStatus: 'RUNNING',
              consecutiveErrorCount: nextErrCount,
              reason: command.payload.summary ?? 'Verification failed; returned to worker',
            },
          });
        }
      }
      return { events, outboxEffects };
    }

    case 'task.reviewVerdict': {
      const task = requireTask(state, command.payload.taskId);
      const run = requireRun(state, task.runId);
      const project = requireEffectiveProject(state, task.projectId);
      if (task.status !== 'IN_REVIEW') {
        throw new CommandRejectedError(
          `Cannot submit review verdict for task ${task.id} in status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }

      if (
        command.payload.reassignProviderId ||
        command.payload.reassignModel ||
        command.payload.reassignEffort
      ) {
        if (command.payload.verdict !== 'REQUEST_CHANGES') {
          throw new CommandRejectedError(
            'reassignProviderId/reassignModel/reassignEffort are only allowed when verdict is REQUEST_CHANGES',
            'INVALID_REASSIGN',
          );
        }
        const allowedProviders =
          project.availableProviders && project.availableProviders.length > 0
            ? project.availableProviders
            : null;
        if (
          command.payload.reassignProviderId &&
          allowedProviders &&
          !allowedProviders.includes(command.payload.reassignProviderId)
        ) {
          throw new CommandRejectedError(
            `reassignProviderId "${command.payload.reassignProviderId}" is not in project availableProviders [${allowedProviders.join(', ')}]`,
            'PROVIDER_NOT_AVAILABLE',
          );
        }
        const targetProvider = command.payload.reassignProviderId ?? task.providerId;
        assertModelAllowed(project, targetProvider, command.payload.reassignModel);
      }

      const existingCycles = Object.values(state.reviewCycles).filter(
        (c) => c.taskId === task.id,
      ).length;
      const reviewCycle: ReviewCycle = {
        id: ctx.nextId(),
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        cycleNumber: existingCycles + 1,
        reviewerSessionId: command.payload.reviewerSessionId,
        verdict: command.payload.verdict,
        reassignProviderId: command.payload.reassignProviderId,
        ...(command.payload.reassignModel
          ? { reassignModel: command.payload.reassignModel }
          : {}),
        ...(command.payload.reassignEffort
          ? { reassignEffort: command.payload.reassignEffort }
          : {}),
        summary: command.payload.summary,
        comments: command.payload.comments,
        createdAt: ctx.now,
        completedAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'reviewCycle.recorded',
        payload: { reviewCycle },
      });

      if (command.payload.verdict === 'REQUEST_CHANGES') {
        const nextRejectCount = task.reviewRejectCount + 1;
        if (nextRejectCount >= project.maxReviewRejects) {
          const detail = `Review rejected ${nextRejectCount} times (limit ${project.maxReviewRejects}): ${command.payload.summary}`;
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            type: 'task.escalated',
            payload: {
              taskId: task.id,
              fromStatus: 'IN_REVIEW',
              reason: 'REVIEW_REJECT_LIMIT',
              detail,
              reviewRejectCount: nextRejectCount,
              consecutiveErrorCount: task.consecutiveErrorCount,
              crashCount: task.crashCount,
            },
          });
          outboxEffects.push({
            type: 'NOTIFY_ESCALATION',
            dedupeKey: `escalate:${task.id}:reject:${nextRejectCount}`,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            reason: 'REVIEW_REJECT_LIMIT',
            detail,
          });
        } else {
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            type: 'task.statusChanged',
            payload: {
              taskId: task.id,
              fromStatus: 'IN_REVIEW',
              toStatus: 'CHANGES_REQUESTED',
              ...(command.payload.reassignProviderId
                ? { providerId: command.payload.reassignProviderId }
                : {}),
              ...(command.payload.reassignModel
                ? { model: command.payload.reassignModel }
                : {}),
              ...(command.payload.reassignEffort
                ? { effort: command.payload.reassignEffort }
                : {}),
              reviewRejectCount: nextRejectCount,
              reason: command.payload.summary,
            },
          });
          outboxEffects.push({
            type: 'DISPATCH_WORKER',
            dedupeKey: `dispatch:${task.id}:rework:${nextRejectCount}`,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            reason: 'CHANGES_REQUESTED',
            ...(command.payload.reassignProviderId
              ? { reassignProviderId: command.payload.reassignProviderId }
              : {}),
            ...(command.payload.reassignModel
              ? { reassignModel: command.payload.reassignModel }
              : {}),
            ...(command.payload.reassignEffort
              ? { reassignEffort: command.payload.reassignEffort }
              : {}),
          });
        }
        return { events, outboxEffects };
      }

      // Verdict === PASS
      if (run.mode === 'single') {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.statusChanged',
          payload: {
            taskId: task.id,
            fromStatus: 'IN_REVIEW',
            toStatus: 'READY_FOR_FINAL_REVIEW',
            reason: 'Single-card quick mode passed review',
          },
        });
        if (run.status === 'ACTIVE') {
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: run.projectId,
            runId: run.id,
            type: 'run.statusChanged',
            payload: {
              runId: run.id,
              fromStatus: run.status,
              toStatus: 'READY_FOR_FINAL_REVIEW',
              reason: 'Single-card task ready for final human review',
            },
          });
          outboxEffects.push({
            type: 'NOTIFY_RUN_READY_FOR_FINAL_REVIEW',
            dedupeKey: `run-final-review:${run.id}:${state.latestSeq + events.length}`,
            projectId: run.projectId,
            runId: run.id,
          });
        }
      } else {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.statusChanged',
          payload: {
            taskId: task.id,
            fromStatus: 'IN_REVIEW',
            toStatus: 'MERGING',
            reason: 'Review passed; merging into integration branch',
          },
        });
        outboxEffects.push({
          type: 'MERGE_TO_INTEGRATION',
          dedupeKey: `merge:${task.id}:${state.latestSeq + events.length}`,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
        });
      }
      return { events, outboxEffects };
    }

    case 'task.mergeCompleted': {
      const task = requireTask(state, command.payload.taskId);
      const run = requireRun(state, task.runId);
      if (task.status !== 'MERGING') {
        throw new CommandRejectedError(
          `Cannot complete merge for task ${task.id} in status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }

      if (command.payload.outcome === 'CONFLICT') {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.statusChanged',
          payload: {
            taskId: task.id,
            fromStatus: 'MERGING',
            toStatus: 'CONFLICT_RESOLVING',
            reason: `Merge conflicts in ${command.payload.conflictFiles.join(', ') || 'working tree'}`,
          },
        });
        outboxEffects.push({
          type: 'DISPATCH_CONFLICT_RESOLVER',
          dedupeKey: `conflict:${task.id}:${state.latestSeq + events.length}`,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          conflictFiles: command.payload.conflictFiles,
        });
        return { events, outboxEffects };
      }

      // Outcome === INTEGRATED
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.statusChanged',
        payload: {
          taskId: task.id,
          fromStatus: 'MERGING',
          toStatus: 'INTEGRATED',
          reason: 'Merged into integration branch',
        },
      });

      const runTasks = Object.values(state.tasks).filter((t) => t.runId === run.id);
      const effectiveStatuses = new Map<string, TaskStatus>(
        runTasks.map((t) => [t.id, t.id === task.id ? 'INTEGRATED' : t.status]),
      );

      // Unlock any downstream BLOCKED tasks whose dependencies are now all INTEGRATED
      for (const candidate of runTasks) {
        if (candidate.status !== 'BLOCKED') continue;
        const allDepsIntegrated = candidate.dependsOn.every(
          (depId) => effectiveStatuses.get(depId) === 'INTEGRATED',
        );
        if (allDepsIntegrated) {
          effectiveStatuses.set(candidate.id, 'READY');
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: candidate.projectId,
            runId: candidate.runId,
            taskId: candidate.id,
            type: 'task.statusChanged',
            payload: {
              taskId: candidate.id,
              fromStatus: 'BLOCKED',
              toStatus: 'READY',
              reason: `Upstream task ${task.id} integrated`,
            },
          });
          outboxEffects.push({
            type: 'DISPATCH_WORKER',
            dedupeKey: `dispatch:${candidate.id}:unlock:${task.id}`,
            projectId: candidate.projectId,
            runId: candidate.runId,
            taskId: candidate.id,
            reason: 'UPSTREAM_INTEGRATED',
          });
        }
      }

      if (command.payload.checkpointRef && command.payload.commitSha) {
        const existingRunCheckpoints = Object.values(state.checkpoints).filter(
          (cp) => cp.runId === run.id,
        ).length;
        const taskStatusesRecord: Record<string, TaskStatus> = {};
        for (const [tid, st] of effectiveStatuses) {
          taskStatusesRecord[tid] = st;
        }
        const checkpoint: Checkpoint = {
          id: ctx.nextId(),
          projectId: run.projectId,
          runId: run.id,
          seq: existingRunCheckpoints + 1,
          gitRef: command.payload.checkpointRef,
          commitSha: command.payload.commitSha,
          eventSeq: state.latestSeq + events.length + 1,
          label: `Post-merge ${task.title}`,
          kind: 'POST_MERGE',
          taskStatuses: taskStatusesRecord,
          createdAt: ctx.now,
        };
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: run.projectId,
          runId: run.id,
          taskId: task.id,
          type: 'checkpoint.created',
          payload: { checkpoint },
        });
      }

      // Check if all non-cancelled tasks in this run are now INTEGRATED
      const activeTasks = runTasks.filter((t) => effectiveStatuses.get(t.id) !== 'CANCELLED');
      const allIntegrated =
        activeTasks.length > 0 &&
        activeTasks.every((t) => effectiveStatuses.get(t.id) === 'INTEGRATED');
      if (allIntegrated && run.status === 'ACTIVE') {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: run.projectId,
          runId: run.id,
          type: 'run.statusChanged',
          payload: {
            runId: run.id,
            fromStatus: run.status,
            toStatus: 'READY_FOR_FINAL_REVIEW',
            reason: 'All tasks integrated into integration branch',
          },
        });
        outboxEffects.push({
          type: 'NOTIFY_RUN_READY_FOR_FINAL_REVIEW',
          dedupeKey: `run-final-review:${run.id}:${state.latestSeq + events.length}`,
          projectId: run.projectId,
          runId: run.id,
        });
      }
      return { events, outboxEffects };
    }

    case 'task.conflictResolved': {
      const task = requireTask(state, command.payload.taskId);
      if (task.status !== 'CONFLICT_RESOLVING') {
        throw new CommandRejectedError(
          `Task ${task.id} is not in CONFLICT_RESOLVING (${task.status})`,
          'INVALID_TRANSITION',
        );
      }
      const handoffPath = command.payload.handoffPath ?? task.handoffPath ?? 'conflict-resolution';
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.statusChanged',
        payload: {
          taskId: task.id,
          fromStatus: 'CONFLICT_RESOLVING',
          toStatus: 'VERIFYING',
          handoffPath,
          reason: 'Conflict resolved; re-running verification gate',
        },
      });
      outboxEffects.push({
        type: 'RUN_VERIFICATION',
        dedupeKey: `verify:${task.id}:conflict:${state.latestSeq + events.length}`,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        handoffPath,
      });
      return { events, outboxEffects };
    }

    case 'task.requestApproval': {
      const task = requireTask(state, command.payload.taskId);
      if (task.status !== 'RUNNING') {
        throw new CommandRejectedError(
          `Cannot request approval for task ${task.id} in status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }
      const approval: ApprovalRequest = {
        id: command.payload.approvalId ?? ctx.nextId(),
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        sessionId: command.payload.sessionId ?? task.activeSessionId,
        acpRequestId: command.payload.acpRequestId,
        kind: command.payload.kind,
        action: command.payload.action,
        targetPath: command.payload.targetPath,
        command: command.payload.command,
        riskLevel: command.payload.riskLevel,
        riskTags: command.payload.riskTags,
        description: command.payload.description,
        status: 'PENDING',
        createdAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'approval.created',
        payload: { approval },
      });
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.statusChanged',
        payload: {
          taskId: task.id,
          fromStatus: 'RUNNING',
          toStatus: 'AWAITING_APPROVAL',
          reason: approval.description,
        },
      });
      return { events, outboxEffects };
    }

    case 'approval.resolve': {
      const approval = state.approvals[command.payload.approvalId];
      if (!approval) {
        throw new CommandRejectedError(
          `Approval request not found: ${command.payload.approvalId}`,
          'APPROVAL_NOT_FOUND',
        );
      }
      if (approval.status !== 'PENDING') {
        throw new CommandRejectedError(
          `Approval request ${approval.id} already resolved (${approval.status})`,
          'ALREADY_RESOLVED',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: approval.projectId,
        runId: approval.runId,
        taskId: approval.taskId,
        type: 'approval.resolved',
        payload: {
          approvalId: approval.id,
          decision: command.payload.decision,
          note: command.payload.note,
          decidedAt: ctx.now,
        },
      });
      if (command.payload.decision === 'ALLOW_PROJECT_WHITELIST' && approval.command) {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: approval.projectId,
          type: 'project.whitelistUpdated',
          payload: {
            projectId: approval.projectId,
            command: approval.command,
          },
        });
      }
      if (approval.taskId) {
        const task = state.tasks[approval.taskId];
        if (task && task.status === 'AWAITING_APPROVAL') {
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            type: 'task.statusChanged',
            payload: {
              taskId: task.id,
              fromStatus: 'AWAITING_APPROVAL',
              toStatus: 'RUNNING',
              reason: `Approval ${command.payload.decision}`,
            },
          });
        }
      }
      outboxEffects.push({
        type: 'NOTIFY_APPROVAL_DECISION',
        dedupeKey: `approval-decision:${approval.id}`,
        projectId: approval.projectId,
        runId: approval.runId,
        taskId: approval.taskId,
        approvalId: approval.id,
        decision: command.payload.decision,
        note: command.payload.note,
      });
      return { events, outboxEffects };
    }

    case 'task.requestClarification': {
      const task = requireTask(state, command.payload.taskId);
      const project = requireEffectiveProject(state, task.projectId);
      if (task.status !== 'RUNNING') {
        throw new CommandRejectedError(
          `Cannot request clarification for task ${task.id} in status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }
      const round = task.clarificationCount + 1;
      const exceededLimit = round > project.maxClarificationRounds;
      const clarificationId = command.payload.clarificationId ?? ctx.nextId();

      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.clarificationRequested',
        payload: {
          taskId: task.id,
          clarificationId,
          question: command.payload.question,
          round,
          escalatedToHuman: exceededLimit,
        },
      });

      if (exceededLimit) {
        const approval: ApprovalRequest = {
          id: ctx.nextId(),
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          sessionId: task.activeSessionId,
          kind: 'HUMAN_CLARIFICATION',
          action: 'task.clarification',
          riskLevel: 'MEDIUM',
          riskTags: ['clarification-limit'],
          description: `Clarification round ${round} exceeded limit (${project.maxClarificationRounds}): ${command.payload.question}`,
          status: 'PENDING',
          createdAt: ctx.now,
        };
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'approval.created',
          payload: { approval },
        });
      } else {
        outboxEffects.push({
          type: 'DELIVER_CLARIFICATION_TO_COORDINATOR',
          dedupeKey: `clarify-coord:${task.id}:${clarificationId}`,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          clarificationId,
          question: command.payload.question,
          round,
        });
      }
      return { events, outboxEffects };
    }

    case 'task.answerClarification': {
      const task = requireTask(state, command.payload.taskId);
      if (task.status !== 'AWAITING_CLARIFICATION' || !task.pendingClarification) {
        throw new CommandRejectedError(
          `Task ${task.id} is not awaiting clarification`,
          'INVALID_TRANSITION',
        );
      }

      if (command.payload.escalateToHuman) {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.clarificationEscalated',
          payload: {
            taskId: task.id,
            clarificationId: task.pendingClarification.id,
            reason: command.payload.answer ?? 'Coordinator escalated clarification to human',
          },
        });
        const approval: ApprovalRequest = {
          id: ctx.nextId(),
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          sessionId: task.activeSessionId,
          kind: 'HUMAN_CLARIFICATION',
          action: 'task.clarification',
          riskLevel: 'MEDIUM',
          riskTags: ['coordinator-escalated'],
          description: task.pendingClarification.question,
          status: 'PENDING',
          createdAt: ctx.now,
        };
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'approval.created',
          payload: { approval },
        });
        return { events, outboxEffects };
      }

      if (!command.payload.answer || !command.payload.answer.trim()) {
        throw new CommandRejectedError('Clarification answer must not be empty', 'EMPTY_ANSWER');
      }

      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.clarificationAnswered',
        payload: {
          taskId: task.id,
          clarificationId: task.pendingClarification.id,
          answer: command.payload.answer,
          answeredBy: command.payload.answeredBy,
        },
      });
      outboxEffects.push({
        type: 'RESUME_WORKER_AFTER_CLARIFICATION',
        dedupeKey: `clarify-resume:${task.id}:${task.pendingClarification.id}`,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        clarificationId: task.pendingClarification.id,
        answer: command.payload.answer,
        answeredBy: command.payload.answeredBy,
      });
      return { events, outboxEffects };
    }

    case 'task.reportError': {
      const task = requireTask(state, command.payload.taskId);
      const project = requireEffectiveProject(state, task.projectId);
      const activeStatuses: TaskStatus[] = [
        'RUNNING',
        'VERIFYING',
        'IN_REVIEW',
        'CONFLICT_RESOLVING',
      ];
      if (!activeStatuses.includes(task.status)) {
        throw new CommandRejectedError(
          `Cannot report runtime error for task ${task.id} in status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }

      if (command.payload.kind === 'SILENT_TIMEOUT') {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.escalated',
          payload: {
            taskId: task.id,
            fromStatus: task.status,
            reason: 'SILENT_TIMEOUT',
            detail: command.payload.message,
            reviewRejectCount: task.reviewRejectCount,
            consecutiveErrorCount: task.consecutiveErrorCount,
            crashCount: task.crashCount,
          },
        });
        outboxEffects.push({
          type: 'NOTIFY_ESCALATION',
          dedupeKey: `escalate:${task.id}:timeout:${state.latestSeq + 1}`,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          reason: 'SILENT_TIMEOUT',
          detail: command.payload.message,
        });
        return { events, outboxEffects };
      }

      if (command.payload.kind === 'CRASH') {
        const nextCrashCount = task.crashCount + 1;
        if (nextCrashCount >= project.maxProcessCrashes) {
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            type: 'task.escalated',
            payload: {
              taskId: task.id,
              fromStatus: task.status,
              reason: 'PROCESS_CRASH_LIMIT',
              detail: command.payload.message,
              reviewRejectCount: task.reviewRejectCount,
              consecutiveErrorCount: task.consecutiveErrorCount,
              crashCount: nextCrashCount,
            },
          });
          outboxEffects.push({
            type: 'NOTIFY_ESCALATION',
            dedupeKey: `escalate:${task.id}:crash:${nextCrashCount}`,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            reason: 'PROCESS_CRASH_LIMIT',
            detail: command.payload.message,
          });
        } else {
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            type: 'task.statusChanged',
            payload: {
              taskId: task.id,
              fromStatus: task.status,
              toStatus: task.status,
              crashCount: nextCrashCount,
              reason: command.payload.message,
            },
          });
          outboxEffects.push({
            type: 'DISPATCH_WORKER',
            dedupeKey: `dispatch:${task.id}:crash:${nextCrashCount}:${state.latestSeq + events.length}`,
            projectId: task.projectId,
            runId: task.runId,
            taskId: task.id,
            reason: 'CRASH_RECOVERY',
          });
        }
        return { events, outboxEffects };
      }

      // kind === 'ERROR'
      const nextErrCount = task.consecutiveErrorCount + 1;
      if (nextErrCount >= project.maxConsecutiveErrors) {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.escalated',
          payload: {
            taskId: task.id,
            fromStatus: task.status,
            reason: 'CONSECUTIVE_ERROR_LIMIT',
            detail: command.payload.message,
            reviewRejectCount: task.reviewRejectCount,
            consecutiveErrorCount: nextErrCount,
            crashCount: task.crashCount,
          },
        });
        outboxEffects.push({
          type: 'NOTIFY_ESCALATION',
          dedupeKey: `escalate:${task.id}:error:${nextErrCount}`,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          reason: 'CONSECUTIVE_ERROR_LIMIT',
          detail: command.payload.message,
        });
      } else {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.statusChanged',
          payload: {
            taskId: task.id,
            fromStatus: task.status,
            toStatus: task.status,
            consecutiveErrorCount: nextErrCount,
            reason: command.payload.message,
          },
        });
      }
      return { events, outboxEffects };
    }

    case 'task.resumeEscalated': {
      const task = requireTask(state, command.payload.taskId);
      if (task.status !== 'PAUSED_ESCALATED') {
        throw new CommandRejectedError(
          `Task ${task.id} is not PAUSED_ESCALATED (${task.status})`,
          'INVALID_TRANSITION',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.statusChanged',
        payload: {
          taskId: task.id,
          fromStatus: 'PAUSED_ESCALATED',
          toStatus: 'RUNNING',
          resetCounters: command.payload.resetCounters,
          reason: command.payload.note ?? 'Resumed by human',
        },
      });
      outboxEffects.push({
        type: 'DISPATCH_WORKER',
        dedupeKey: `dispatch:${task.id}:resume:${state.latestSeq + 1}`,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        reason: 'RESUMED',
      });
      return { events, outboxEffects };
    }

    case 'task.pause': {
      const task = requireTask(state, command.payload.taskId);
      const pausableStatuses: TaskStatus[] = [
        'BLOCKED',
        'READY',
        'DISPATCHED',
        'RUNNING',
        'AWAITING_APPROVAL',
        'AWAITING_CLARIFICATION',
        'VERIFYING',
        'IN_REVIEW',
        'CHANGES_REQUESTED',
        'MERGING',
        'CONFLICT_RESOLVING',
      ];
      if (!pausableStatuses.includes(task.status)) {
        throw new CommandRejectedError(
          `Cannot pause task ${task.id} from status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }
      const pausedBy = command.payload.pausedBy ?? 'HUMAN';
      const detail =
        command.payload.reason?.trim() ||
        (pausedBy === 'COORDINATOR' ? 'Paused by coordinator' : 'Paused by human');
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.escalated',
        payload: {
          taskId: task.id,
          fromStatus: task.status,
          reason: 'MANUAL_ESCALATION',
          detail,
          reviewRejectCount: task.reviewRejectCount,
          consecutiveErrorCount: task.consecutiveErrorCount,
          crashCount: task.crashCount,
        },
      });
      outboxEffects.push({
        type: 'STOP_TASK_SESSION',
        dedupeKey: `stop-session:${task.id}:${state.latestSeq + events.length}`,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        reason: detail,
      });
      return { events, outboxEffects };
    }

    case 'task.updateDependencies': {
      const task = requireTask(state, command.payload.taskId);
      if (task.status === 'INTEGRATED' || task.status === 'CANCELLED') {
        throw new CommandRejectedError(
          `Cannot update dependencies for task ${task.id} in status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }
      const nextDependsOn = [...new Set(command.payload.dependsOn)];
      if (nextDependsOn.includes(task.id)) {
        throw new CommandRejectedError(
          `Task ${task.id} cannot depend on itself`,
          'DAG_CYCLE',
        );
      }
      for (const depId of nextDependsOn) {
        const dep = state.tasks[depId];
        if (!dep || dep.runId !== task.runId) {
          throw new CommandRejectedError(
            `Task ${task.id} depends on unknown or cross-run task ${depId}`,
            'UNKNOWN_DEPENDENCY',
          );
        }
      }
      const runTasks = Object.values(state.tasks)
        .filter((t) => t.runId === task.runId)
        .map((t) => (t.id === task.id ? { ...t, dependsOn: nextDependsOn } : t));
      assertNoDagCycle(runTasks);

      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.dependenciesUpdated',
        payload: {
          taskId: task.id,
          dependsOn: nextDependsOn,
        },
      });

      const hasUnresolvedDep = nextDependsOn.some(
        (depId) => state.tasks[depId]?.status !== 'INTEGRATED',
      );
      if (task.status === 'BLOCKED' && !hasUnresolvedDep) {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.statusChanged',
          payload: {
            taskId: task.id,
            fromStatus: 'BLOCKED',
            toStatus: 'READY',
            reason: 'Dependencies updated; all upstream tasks integrated',
          },
        });
        outboxEffects.push({
          type: 'DISPATCH_WORKER',
          dedupeKey: `dispatch:${task.id}:deps:${state.latestSeq + events.length}`,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          reason: 'UPSTREAM_INTEGRATED',
        });
      } else if (task.status === 'READY' && hasUnresolvedDep) {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          type: 'task.statusChanged',
          payload: {
            taskId: task.id,
            fromStatus: 'READY',
            toStatus: 'BLOCKED',
            reason: 'Dependencies updated; waiting on upstream dependencies',
          },
        });
      }
      return { events, outboxEffects };
    }

    case 'checkpoint.rollback': {
      const run = requireRun(state, command.payload.runId);
      const targetCp = state.checkpoints[command.payload.targetCheckpointId];
      if (!targetCp || targetCp.runId !== run.id) {
        throw new CommandRejectedError(
          `Checkpoint not found in run ${run.id}: ${command.payload.targetCheckpointId}`,
          'CHECKPOINT_NOT_FOUND',
        );
      }

      const runTasks = Object.values(state.tasks).filter((t) => t.runId === run.id);
      const activeExecStatuses: TaskStatus[] = [
        'DISPATCHED',
        'RUNNING',
        'AWAITING_APPROVAL',
        'AWAITING_CLARIFICATION',
        'VERIFYING',
        'IN_REVIEW',
        'MERGING',
        'CONFLICT_RESOLVING',
      ];
      const activeTaskIds = runTasks
        .filter((t) => activeExecStatuses.includes(t.status))
        .map((t) => t.id);
      if (activeTaskIds.length > 0) {
        throw new CommandRejectedError(
          `Cannot rollback run ${run.id} while active tasks are running: ${activeTaskIds.join(', ')}`,
          'ACTIVE_TASKS_RUNNING',
        );
      }

      // Tasks that were already INTEGRATED at the target checkpoint remain INTEGRATED;
      // tasks integrated AFTER the target checkpoint revert while keeping their branch/worktree/handoff.
      const remainingIntegratedIds = new Set<string>(
        runTasks
          .filter(
            (t) =>
              t.status === 'INTEGRATED' &&
              targetCp.taskStatuses[t.id] === 'INTEGRATED',
          )
          .map((t) => t.id),
      );

      const revertedTaskIds: string[] = [];
      const restoredStatuses: Record<string, TaskStatus> = {};
      for (const task of runTasks) {
        if (task.status !== 'INTEGRATED' && task.status !== 'READY_FOR_FINAL_REVIEW') {
          continue;
        }
        if (targetCp.taskStatuses[task.id] === 'INTEGRATED') {
          continue;
        }
        const snapStatus = targetCp.taskStatuses[task.id];
        let nextStatus: TaskStatus = 'READY';
        if (snapStatus === 'DRAFT') {
          nextStatus = 'DRAFT';
        } else if (snapStatus === 'BLOCKED') {
          const hasUnresolvedDep = task.dependsOn.some(
            (depId) => !remainingIntegratedIds.has(depId),
          );
          nextStatus = hasUnresolvedDep ? 'BLOCKED' : 'READY';
        }
        revertedTaskIds.push(task.id);
        restoredStatuses[task.id] = nextStatus;
      }

      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'checkpoint.rolledBack',
        payload: {
          runId: run.id,
          targetCheckpointId: targetCp.id,
          backupCheckpoint: command.payload.backupCheckpoint,
          revertedTaskIds,
          restoredStatuses,
          ...(command.payload.reason ? { reason: command.payload.reason } : {}),
        },
      });

      if (run.status === 'READY_FOR_FINAL_REVIEW') {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: run.projectId,
          runId: run.id,
          type: 'run.statusChanged',
          payload: {
            runId: run.id,
            fromStatus: 'READY_FOR_FINAL_REVIEW',
            toStatus: 'ACTIVE',
            reason: `Rolled back to checkpoint #${targetCp.seq}`,
          },
        });
      }
      return { events, outboxEffects };
    }

    case 'task.cancel': {
      const task = requireTask(state, command.payload.taskId);
      if (task.status === 'INTEGRATED' || task.status === 'CANCELLED') {
        throw new CommandRejectedError(
          `Cannot cancel task ${task.id} in status ${task.status}`,
          'INVALID_TRANSITION',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: task.projectId,
        runId: task.runId,
        taskId: task.id,
        type: 'task.statusChanged',
        payload: {
          taskId: task.id,
          fromStatus: task.status,
          toStatus: 'CANCELLED',
          reason: command.payload.reason ?? 'Cancelled by human',
        },
      });
      if (
        task.activeSessionId ||
        (task.status !== 'DRAFT' && task.status !== 'BLOCKED' && task.status !== 'READY')
      ) {
        outboxEffects.push({
          type: 'STOP_TASK_SESSION',
          dedupeKey: `stop-session:${task.id}:${state.latestSeq + events.length}`,
          projectId: task.projectId,
          runId: task.runId,
          taskId: task.id,
          reason: command.payload.reason ?? 'Cancelled by human',
        });
      }
      return { events, outboxEffects };
    }

    case 'run.openPr': {
      const run = requireRun(state, command.payload.runId);
      if (run.status !== 'READY_FOR_FINAL_REVIEW' && run.status !== 'PR_OPEN') {
        throw new CommandRejectedError(
          `Cannot open PR for run ${run.id} in status ${run.status}`,
          'INVALID_TRANSITION',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'run.prUpdated',
        payload: {
          runId: run.id,
          prNumber: command.payload.prNumber,
          prUrl: command.payload.prUrl,
          prStatus: 'OPEN',
        },
      });
      if (run.status !== 'PR_OPEN') {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: run.projectId,
          runId: run.id,
          type: 'run.statusChanged',
          payload: {
            runId: run.id,
            fromStatus: run.status,
            toStatus: 'PR_OPEN',
            reason: `Opened PR #${command.payload.prNumber}`,
          },
        });
      }
      return { events, outboxEffects };
    }

    case 'run.updatePrStatus': {
      const run = requireRun(state, command.payload.runId);
      if (run.status !== 'PR_OPEN') {
        throw new CommandRejectedError(
          `Cannot update PR status for run ${run.id} in status ${run.status}`,
          'INVALID_TRANSITION',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'run.prUpdated',
        payload: {
          runId: run.id,
          prStatus: command.payload.prStatus,
        },
      });
      if (command.payload.prStatus === 'MERGED') {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: run.projectId,
          runId: run.id,
          type: 'run.statusChanged',
          payload: {
            runId: run.id,
            fromStatus: 'PR_OPEN',
            toStatus: 'DONE',
            reason: 'GitHub PR merged',
          },
        });
        outboxEffects.push({
          type: 'CLEANUP_WORKTREES',
          dedupeKey: `cleanup:${run.id}:pr-merged`,
          projectId: run.projectId,
          runId: run.id,
        });
      }
      return { events, outboxEffects };
    }

    case 'run.mergeLocal': {
      const run = requireRun(state, command.payload.runId);
      if (run.status !== 'READY_FOR_FINAL_REVIEW' && run.status !== 'PR_OPEN') {
        throw new CommandRejectedError(
          `Cannot locally merge run ${run.id} from status ${run.status}`,
          'INVALID_TRANSITION',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'run.statusChanged',
        payload: {
          runId: run.id,
          fromStatus: run.status,
          toStatus: 'MERGED',
          reason: 'Merged locally into base branch',
        },
      });
      return { events, outboxEffects };
    }

    case 'run.complete': {
      const run = requireRun(state, command.payload.runId);
      if (run.status !== 'MERGED' && run.status !== 'PR_OPEN' && run.status !== 'READY_FOR_FINAL_REVIEW') {
        throw new CommandRejectedError(
          `Cannot complete run ${run.id} from status ${run.status}`,
          'INVALID_TRANSITION',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'run.statusChanged',
        payload: {
          runId: run.id,
          fromStatus: run.status,
          toStatus: 'DONE',
          reason: command.payload.reason ?? 'Completed by human',
        },
      });
      outboxEffects.push({
        type: 'CLEANUP_WORKTREES',
        dedupeKey: `cleanup:${run.id}:done`,
        projectId: run.projectId,
        runId: run.id,
      });
      return { events, outboxEffects };
    }

    case 'diffComment.add': {
      const run = requireRun(state, command.payload.runId);
      const task = requireTask(state, command.payload.taskId);
      const commentId = command.payload.id ?? ctx.nextId();
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        taskId: task.id,
        type: 'diffComment.added',
        payload: {
          comment: {
            id: commentId,
            projectId: run.projectId,
            runId: run.id,
            taskId: task.id,
            filePath: command.payload.filePath,
            startLine: command.payload.startLine,
            endLine: command.payload.endLine,
            side: command.payload.side,
            codeSnippet: command.payload.codeSnippet,
            body: command.payload.body,
            status: 'DRAFT',
            createdAt: ctx.now,
            updatedAt: ctx.now,
          },
        },
      });
      return { events, outboxEffects };
    }

    case 'diffComment.dispatch': {
      const run = requireRun(state, command.payload.runId);
      const task = requireTask(state, command.payload.taskId);
      if (task.runId !== run.id) {
        throw new CommandRejectedError(
          `Task ${task.id} does not belong to run ${run.id}`,
          'TASK_RUN_MISMATCH',
        );
      }
      const commentIds = [...new Set(command.payload.commentIds)];
      for (const cid of commentIds) {
        const comment = state.diffComments[cid];
        if (!comment) {
          throw new CommandRejectedError(`Diff comment not found: ${cid}`, 'COMMENT_NOT_FOUND');
        }
        if (comment.runId !== run.id || comment.taskId !== task.id) {
          throw new CommandRejectedError(
            `Diff comment ${cid} does not belong to run ${run.id} / task ${task.id}`,
            'COMMENT_TASK_MISMATCH',
          );
        }
        if (comment.status === 'DISPATCHED') {
          throw new CommandRejectedError(
            `Diff comment ${cid} has already been dispatched`,
            'COMMENT_ALREADY_DISPATCHED',
          );
        }
      }

      if (task.status === 'DRAFT' || task.status === 'BLOCKED' || task.status === 'CANCELLED') {
        throw new CommandRejectedError(
          `Cannot dispatch diff comments for task ${task.id} in status ${task.status}`,
          'INVALID_TASK_STATE',
        );
      }

      if (
        task.status === 'INTEGRATED' ||
        task.status === 'READY_FOR_FINAL_REVIEW' ||
        task.status === 'IN_REVIEW' ||
        task.status === 'VERIFYING'
      ) {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: run.projectId,
          runId: run.id,
          taskId: task.id,
          type: 'task.statusChanged',
          payload: {
            taskId: task.id,
            fromStatus: task.status,
            toStatus: 'CHANGES_REQUESTED',
            reason: '人工 Diff 逐行批注打回返工',
          },
        });
        if (run.status === 'READY_FOR_FINAL_REVIEW') {
          events.push({
            id: nextEventId(),
            timestamp: ctx.now,
            projectId: run.projectId,
            runId: run.id,
            type: 'run.statusChanged',
            payload: {
              runId: run.id,
              fromStatus: run.status,
              toStatus: 'ACTIVE',
              reason: '因 Diff 批注重开修补，Run 恢复进行中',
            },
          });
        }
      } else if (task.status === 'PAUSED_ESCALATED') {
        events.push({
          id: nextEventId(),
          timestamp: ctx.now,
          projectId: run.projectId,
          runId: run.id,
          taskId: task.id,
          type: 'task.statusChanged',
          payload: {
            taskId: task.id,
            fromStatus: 'PAUSED_ESCALATED',
            toStatus: 'CHANGES_REQUESTED',
            reason: '人工 Diff 逐行批注打回，从熔断状态转返工',
          },
        });
      }

      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        taskId: task.id,
        type: 'diffComment.dispatched',
        payload: {
          runId: run.id,
          taskId: task.id,
          commentIds,
        },
      });
      outboxEffects.push({
        type: 'DISPATCH_DIFF_COMMENTS',
        dedupeKey: `diff-comments:${task.id}:${state.latestSeq + events.length}:${commentIds.join(',')}`,
        projectId: run.projectId,
        runId: run.id,
        taskId: task.id,
        commentIds,
      });
      return { events, outboxEffects };
    }

    case 'diffComment.remove': {
      const run = requireRun(state, command.payload.runId);
      const task = requireTask(state, command.payload.taskId);
      const comment = state.diffComments[command.payload.commentId];
      if (!comment) {
        throw new CommandRejectedError(
          `Diff comment not found: ${command.payload.commentId}`,
          'COMMENT_NOT_FOUND',
        );
      }
      if (comment.runId !== run.id || comment.taskId !== task.id) {
        throw new CommandRejectedError(
          `Diff comment ${comment.id} does not belong to run ${run.id} / task ${task.id}`,
          'COMMENT_TASK_MISMATCH',
        );
      }
      if (comment.status !== 'DRAFT') {
        throw new CommandRejectedError(
          `Only DRAFT diff comments can be removed (current: ${comment.status})`,
          'COMMENT_ALREADY_DISPATCHED',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        taskId: task.id,
        type: 'diffComment.removed',
        payload: {
          runId: run.id,
          taskId: task.id,
          commentId: comment.id,
        },
      });
      return { events, outboxEffects };
    }

    case 'project.updateMemorySync': {
      const project = requireProject(state, command.payload.projectId);
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: project.id,
        type: 'project.memorySyncUpdated',
        payload: {
          projectId: project.id,
          syncMemoryToRepo: command.payload.syncMemoryToRepo,
        },
      });
      return { events, outboxEffects };
    }

    case 'project.updateIntegrations': {
      const project = requireProject(state, command.payload.projectId);
      const payload: Extract<UnsequencedServerEvent, { type: 'project.integrationsUpdated' }>['payload'] = {
        projectId: project.id,
      };
      const rawGithubRepo: string | null | undefined = command.payload.githubRepo;
      if (rawGithubRepo !== undefined) {
        const v = (rawGithubRepo ?? '').trim();
        payload.githubRepo = v ? v : null;
      }
      const rawLinearTeamId: string | null | undefined = command.payload.linearTeamId;
      if (rawLinearTeamId !== undefined) {
        const v = (rawLinearTeamId ?? '').trim();
        payload.linearTeamId = v ? v : null;
      }
      if (command.payload.autoWritebackLinear !== undefined) {
        payload.autoWritebackLinear = command.payload.autoWritebackLinear;
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: project.id,
        type: 'project.integrationsUpdated',
        payload,
      });
      return { events, outboxEffects };
    }

    case 'coordinator.startTurn': {
      const run = requireRun(state, command.payload.runId);
      const id = command.payload.turnId ?? ctx.nextId();
      if (state.coordinatorTurns?.[id]) {
        throw new CommandRejectedError(`Coordinator turn already exists: ${id}`, 'DUPLICATE_TURN');
      }
      const seqNumber = nextCoordinatorTurnSeq(state, run.id);
      const turn: CoordinatorTurn = {
        id,
        projectId: run.projectId,
        runId: run.id,
        seqNumber,
        origin: command.payload.origin ?? 'USER',
        userPrompt: command.payload.userPrompt,
        assistantText: '',
        traceItems: [],
        status: 'STREAMING',
        providerId: command.payload.providerId,
        ...(command.payload.model ? { model: command.payload.model } : {}),
        ...(command.payload.effort ? { effort: command.payload.effort } : {}),
        startedAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'coordinator.turnStarted',
        payload: { turn },
      });
      return { events, outboxEffects };
    }

    case 'coordinator.finishTurn': {
      const run = requireRun(state, command.payload.runId);
      const existing = state.coordinatorTurns?.[command.payload.turnId];
      if (!existing) {
        throw new CommandRejectedError(
          `Coordinator turn not found: ${command.payload.turnId}`,
          'TURN_NOT_FOUND',
        );
      }
      if (existing.runId !== run.id) {
        throw new CommandRejectedError(
          `Coordinator turn ${existing.id} does not belong to run ${run.id}`,
          'TURN_RUN_MISMATCH',
        );
      }
      const turn: CoordinatorTurn = {
        ...existing,
        status: command.payload.status,
        assistantText: command.payload.assistantText,
        traceItems: command.payload.traceItems,
        ...(command.payload.stopReason !== undefined
          ? { stopReason: command.payload.stopReason }
          : {}),
        ...(command.payload.errorMessage !== undefined
          ? { errorMessage: command.payload.errorMessage }
          : {}),
        ...(command.payload.usageUsed !== undefined
          ? { usageUsed: command.payload.usageUsed }
          : {}),
        ...(command.payload.usageSize !== undefined
          ? { usageSize: command.payload.usageSize }
          : {}),
        completedAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'coordinator.turnFinished',
        payload: { turn },
      });
      return { events, outboxEffects };
    }

    case 'coordinator.resetSession': {
      const run = requireRun(state, command.payload.runId);
      const project = requireEffectiveProject(state, run.projectId);
      const providerId: CliProviderId =
        project.coordinatorProvider ?? project.roleBindings.COORDINATOR?.providerId ?? 'agy';
      const model =
        run.coordinatorModel ?? project.coordinatorModel ?? project.roleBindings.COORDINATOR?.model;
      const effort =
        run.coordinatorEffort ??
        project.coordinatorEffort ??
        project.roleBindings.COORDINATOR?.effort;
      const seqNumber = nextCoordinatorTurnSeq(state, run.id);
      const turn: CoordinatorTurn = {
        id: ctx.nextId(),
        projectId: run.projectId,
        runId: run.id,
        seqNumber,
        origin: 'SYSTEM_RESET',
        userPrompt: command.payload.reason?.trim() || '会话上下文已重置',
        assistantText: '',
        traceItems: [],
        status: 'COMPLETED',
        providerId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        startedAt: ctx.now,
        completedAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'coordinator.turnFinished',
        payload: { turn },
      });
      return { events, outboxEffects };
    }

    case 'project.archive': {
      const project = requireProject(state, command.payload.projectId);
      if (command.payload.archived) {
        const projectTasks = Object.values(state.tasks).filter(
          (task) => task.projectId === project.id,
        );
        assertNoActiveTasksForArchive(
          projectTasks,
          '该项目存在进行中的任务，请先等待完成或暂停后再归档',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: project.id,
        type: 'project.archived',
        payload: {
          projectId: project.id,
          archivedAt: command.payload.archived ? ctx.now : null,
        },
      });
      return { events, outboxEffects };
    }

    case 'run.archive': {
      const run = requireRun(state, command.payload.runId);
      if (command.payload.archived) {
        const runTasks = Object.values(state.tasks).filter((task) => task.runId === run.id);
        assertNoActiveTasksForArchive(
          runTasks,
          '该对话存在进行中的任务，请先等待完成或暂停后再归档',
        );
      }
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'run.archived',
        payload: {
          projectId: run.projectId,
          runId: run.id,
          archivedAt: command.payload.archived ? ctx.now : null,
        },
      });
      return { events, outboxEffects };
    }

    case 'run.delete': {
      const run = requireRun(state, command.payload.runId);
      const deletedTaskIds = Object.values(state.tasks)
        .filter((task) => task.runId === run.id)
        .map((task) => task.id);
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: run.projectId,
        runId: run.id,
        type: 'run.deleted',
        payload: {
          projectId: run.projectId,
          runId: run.id,
          deletedTaskIds,
        },
      });
      return { events, outboxEffects };
    }

    case 'project.delete': {
      const project = requireProject(state, command.payload.projectId);
      const projectRuns = Object.values(state.runs).filter(
        (run) => run.projectId === project.id,
      );
      const deletedRunIds = projectRuns.map((run) => run.id);
      const runIdSet = new Set(deletedRunIds);
      const deletedTaskIds = Object.values(state.tasks)
        .filter((task) => task.projectId === project.id || runIdSet.has(task.runId))
        .map((task) => task.id);
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: project.id,
        type: 'project.deleted',
        payload: {
          projectId: project.id,
          deletedRunIds,
          deletedTaskIds,
        },
      });
      return { events, outboxEffects };
    }

    case 'strategy.create': {
      if (!isCoordinatorCapableProvider(command.payload.coordinatorProvider)) {
        throw new CommandRejectedError(
          `Provider "${command.payload.coordinatorProvider}" cannot be used as coordinatorProvider`,
          'INVALID_COORDINATOR_PROVIDER',
        );
      }
      const id = command.payload.id ?? ctx.nextId();
      if (state.strategies[id]) {
        throw new CommandRejectedError(`Strategy already exists: ${id}`, 'DUPLICATE_STRATEGY');
      }
      const existingStrategies = Object.values(state.strategies);
      const isDefault =
        existingStrategies.length === 0 ? true : command.payload.isDefault === true;
      const previousDefaultId = isDefault
        ? existingStrategies.find((s) => s.isDefault)?.id
        : undefined;
      const availableProviders = normalizeStrategyProviders(
        command.payload.coordinatorProvider,
        command.payload.availableProviders,
      );
      const allowedModelsByProvider = normalizeStrategyAllowedModels(
        command.payload.allowedModelsByProvider,
      );
      const strategy: CollaborationStrategy = {
        id,
        name: command.payload.name.trim(),
        isDefault,
        coordinatorProvider: command.payload.coordinatorProvider,
        ...(command.payload.coordinatorModel
          ? { coordinatorModel: command.payload.coordinatorModel }
          : {}),
        ...(command.payload.coordinatorEffort
          ? { coordinatorEffort: command.payload.coordinatorEffort }
          : {}),
        availableProviders,
        ...(allowedModelsByProvider ? { allowedModelsByProvider } : {}),
        permissionMode: command.payload.permissionMode ?? 'GRADED',
        autoApprovePlan: command.payload.autoApprovePlan ?? false,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        type: 'strategy.created',
        payload: {
          strategy,
          ...(previousDefaultId ? { previousDefaultId } : {}),
        },
      });
      return { events, outboxEffects };
    }

    case 'strategy.update': {
      const existing = requireStrategy(state, command.payload.strategyId);
      const coordinatorProvider =
        command.payload.coordinatorProvider ?? existing.coordinatorProvider;
      if (!isCoordinatorCapableProvider(coordinatorProvider)) {
        throw new CommandRejectedError(
          `Provider "${coordinatorProvider}" cannot be used as coordinatorProvider`,
          'INVALID_COORDINATOR_PROVIDER',
        );
      }
      const availableProviders = normalizeStrategyProviders(
        coordinatorProvider,
        command.payload.availableProviders ?? existing.availableProviders,
      );
      const coordinatorModel =
        command.payload.coordinatorModel === null
          ? undefined
          : (command.payload.coordinatorModel ?? existing.coordinatorModel);
      const coordinatorEffort =
        command.payload.coordinatorEffort === null
          ? undefined
          : (command.payload.coordinatorEffort ?? existing.coordinatorEffort);
      const allowedModelsByProvider =
        command.payload.allowedModelsByProvider === null
          ? undefined
          : command.payload.allowedModelsByProvider !== undefined
            ? normalizeStrategyAllowedModels(command.payload.allowedModelsByProvider)
            : normalizeStrategyAllowedModels(existing.allowedModelsByProvider);
      const isDefault =
        command.payload.isDefault === true ? true : existing.isDefault;

      const strategy: CollaborationStrategy = {
        id: existing.id,
        name: (command.payload.name ?? existing.name).trim(),
        isDefault,
        coordinatorProvider,
        ...(coordinatorModel ? { coordinatorModel } : {}),
        ...(coordinatorEffort ? { coordinatorEffort } : {}),
        availableProviders,
        ...(allowedModelsByProvider ? { allowedModelsByProvider } : {}),
        permissionMode: command.payload.permissionMode ?? existing.permissionMode,
        autoApprovePlan: command.payload.autoApprovePlan ?? existing.autoApprovePlan,
        createdAt: existing.createdAt,
        updatedAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        type: 'strategy.updated',
        payload: { strategy },
      });
      return { events, outboxEffects };
    }

    case 'strategy.delete': {
      const existing = requireStrategy(state, command.payload.strategyId);
      const allStrategies = Object.values(state.strategies);
      if (allStrategies.length <= 1) {
        throw new CommandRejectedError(
          '至少需要保留 1 条模型协作策略，无法删除最后一条策略',
          'CANNOT_DELETE_LAST_STRATEGY',
        );
      }
      const referencingProjects = Object.values(state.projects).filter(
        (p) => p.strategyId === existing.id,
      );
      if (referencingProjects.length > 0) {
        const activeCount = referencingProjects.filter((p) => !p.archivedAt).length;
        const archivedCount = referencingProjects.length - activeCount;
        const previewNames = referencingProjects
          .slice(0, 3)
          .map((p) => p.name)
          .join('、');
        const extraSuffix =
          referencingProjects.length > 3 ? ` 等 ${referencingProjects.length} 个项目` : '';
        throw new CommandRejectedError(
          `策略「${existing.name}」仍被项目引用（活跃 ${activeCount} 个、已归档 ${archivedCount} 个：${previewNames}${extraSuffix}），请先为这些项目换绑其他策略后再删除`,
          'STRATEGY_IN_USE',
        );
      }

      let promotedDefaultId: string | undefined;
      if (existing.isDefault) {
        const remaining = allStrategies
          .filter((s) => s.id !== existing.id)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
        promotedDefaultId = remaining[0]?.id;
      }

      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        type: 'strategy.deleted',
        payload: {
          strategyId: existing.id,
          ...(promotedDefaultId ? { promotedDefaultId } : {}),
        },
      });
      return { events, outboxEffects };
    }

    case 'strategy.setDefault': {
      const existing = requireStrategy(state, command.payload.strategyId);
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        type: 'strategy.defaultChanged',
        payload: { strategyId: existing.id },
      });
      return { events, outboxEffects };
    }

    case 'project.updateConfig': {
      const project = requireProject(state, command.payload.projectId);
      if (
        command.payload.strategyId !== undefined &&
        command.payload.strategyId !== null
      ) {
        requireStrategy(state, command.payload.strategyId);
      }
      const verifyCommands =
        command.payload.verifyCommands !== undefined
          ? command.payload.verifyCommands.map((cmd) => cmd.trim()).filter((cmd) => cmd.length > 0)
          : undefined;
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        projectId: project.id,
        type: 'project.configUpdated',
        payload: {
          projectId: project.id,
          ...(command.payload.strategyId !== undefined
            ? { strategyId: command.payload.strategyId }
            : {}),
          ...(verifyCommands !== undefined ? { verifyCommands } : {}),
        },
      });
      return { events, outboxEffects };
    }

    case 'provider.customAcp.upsert': {
      let candidateId: string;
      if (command.payload.id !== undefined) {
        candidateId = command.payload.id.trim();
      } else {
        const rawSource = (command.payload.slug ?? command.payload.name)
          .trim()
          .replace(/^custom-acp:/i, '');
        const normalizedSlug = rawSource
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '');
        candidateId = `custom-acp:${normalizedSlug}`;
      }
      if (!isCustomAcpProviderId(candidateId)) {
        throw new CommandRejectedError(
          `自定义 ACP 引擎 ID 不合法：${candidateId}（需符合 custom-acp:<slug>，仅小写字母、数字和连字符，最多 40 位）`,
          'INVALID_PROVIDER_ID',
        );
      }
      const id: CustomAcpProviderId = candidateId;
      const existing = state.customAcpProviders[id];
      const args =
        command.payload.args !== undefined
          ? [...command.payload.args]
          : existing
            ? [...existing.args]
            : [];
      const envKeysRaw =
        command.payload.envKeys !== undefined
          ? [...new Set(command.payload.envKeys.map((k) => k.trim()).filter((k) => k.length > 0))]
          : existing?.envKeys;
      const provider: CustomAcpProvider = {
        id,
        name: command.payload.name.trim(),
        command: command.payload.command.trim(),
        args,
        ...(envKeysRaw && envKeysRaw.length > 0 ? { envKeys: envKeysRaw } : {}),
        enabled: command.payload.enabled ?? existing?.enabled ?? true,
        createdAt: existing?.createdAt ?? ctx.now,
        updatedAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        type: 'provider.customAcp.upserted',
        payload: { provider },
      });
      return { events, outboxEffects };
    }

    case 'provider.customAcp.delete': {
      const providerId = command.payload.providerId.trim();
      const existing = state.customAcpProviders[providerId];
      if (!existing) {
        throw new CommandRejectedError(
          `Custom ACP provider not found: ${providerId}`,
          'PROVIDER_NOT_FOUND',
        );
      }

      const refStrategyNames: string[] = [];
      for (const strategy of Object.values(state.strategies)) {
        if (
          strategy.coordinatorProvider === existing.id ||
          strategy.availableProviders.includes(existing.id)
        ) {
          refStrategyNames.push(strategy.name);
        }
      }

      const refProjectNames: string[] = [];
      for (const project of Object.values(state.projects)) {
        const usedInRoles = Object.values(project.roleBindings ?? {}).some(
          (binding) => binding?.providerId === existing.id,
        );
        if (
          project.coordinatorProvider === existing.id ||
          project.availableProviders?.includes(existing.id) ||
          usedInRoles
        ) {
          refProjectNames.push(project.archivedAt ? `${project.name}(已归档)` : project.name);
        }
      }

      if (refStrategyNames.length > 0 || refProjectNames.length > 0) {
        const parts: string[] = [];
        if (refStrategyNames.length > 0) {
          parts.push(`策略：${refStrategyNames.join('、')}`);
        }
        if (refProjectNames.length > 0) {
          parts.push(`项目：${refProjectNames.join('、')}`);
        }
        throw new CommandRejectedError(
          `自定义 ACP 引擎「${existing.name}」(${existing.id}) 仍被引用（${parts.join('；')}），请先解除引用后再删除`,
          'PROVIDER_IN_USE',
        );
      }

      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        type: 'provider.customAcp.deleted',
        payload: { providerId: existing.id },
      });
      return { events, outboxEffects };
    }

    case 'provider.api.upsert': {
      let candidateId: string;
      if (command.payload.id !== undefined) {
        candidateId = command.payload.id.trim();
      } else {
        const rawSource = (command.payload.slug ?? command.payload.name)
          .trim()
          .replace(/^api:/i, '');
        const normalizedSlug = rawSource
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '');
        candidateId = `api:${normalizedSlug}`;
      }
      if (!isApiProviderId(candidateId)) {
        throw new CommandRejectedError(
          `直连 API 渠道 ID 不合法：${candidateId}（需符合 api:<slug>，仅小写字母、数字和连字符，最多 40 位）`,
          'INVALID_PROVIDER_ID',
        );
      }
      const id: ApiProviderId = candidateId;
      const existing = state.apiProviders[id];

      const models: ApiProviderModel[] = (() => {
        const source = command.payload.models ?? existing?.models ?? [];
        const deduped: ApiProviderModel[] = [];
        const seen = new Set<string>();
        for (const item of source) {
          const mid = item.id.trim();
          if (!mid || seen.has(mid)) continue;
          seen.add(mid);
          deduped.push({
            id: mid,
            name: item.name.trim() || mid,
            ...(item.contextWindow !== undefined ? { contextWindow: item.contextWindow } : {}),
            ...(item.supportsReasoning !== undefined
              ? { supportsReasoning: item.supportsReasoning }
              : {}),
            ...(item.supportedEfforts && item.supportedEfforts.length > 0
              ? { supportedEfforts: [...new Set(item.supportedEfforts)] }
              : {}),
            enabled: item.enabled ?? true,
          });
        }
        return deduped;
      })();

      const baseUrl =
        command.payload.baseUrl === null
          ? undefined
          : command.payload.baseUrl !== undefined
            ? command.payload.baseUrl.trim() || undefined
            : existing?.baseUrl;

      const defaultModel =
        command.payload.defaultModel === null
          ? undefined
          : command.payload.defaultModel !== undefined
            ? command.payload.defaultModel.trim() || undefined
            : existing?.defaultModel;

      const defaultEffort =
        command.payload.defaultEffort === null
          ? undefined
          : command.payload.defaultEffort !== undefined
            ? command.payload.defaultEffort
            : existing?.defaultEffort;

      const provider: ApiProviderChannel = {
        id,
        name: command.payload.name.trim(),
        vendor: command.payload.vendor,
        ...(baseUrl ? { baseUrl } : {}),
        enabled: command.payload.enabled ?? existing?.enabled ?? true,
        models,
        ...(defaultModel ? { defaultModel } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
        createdAt: existing?.createdAt ?? ctx.now,
        updatedAt: ctx.now,
      };
      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        type: 'provider.api.upserted',
        payload: { provider },
      });
      return { events, outboxEffects };
    }

    case 'provider.api.delete': {
      const providerId = command.payload.providerId.trim();
      const existing = state.apiProviders[providerId];
      if (!existing) {
        throw new CommandRejectedError(
          `API provider not found: ${providerId}`,
          'PROVIDER_NOT_FOUND',
        );
      }

      const refStrategyNames: string[] = [];
      for (const strategy of Object.values(state.strategies)) {
        if (
          strategy.coordinatorProvider === existing.id ||
          strategy.availableProviders.includes(existing.id)
        ) {
          refStrategyNames.push(strategy.name);
        }
      }

      const refProjectNames: string[] = [];
      for (const project of Object.values(state.projects)) {
        const usedInRoles = Object.values(project.roleBindings ?? {}).some(
          (binding) => binding?.providerId === existing.id,
        );
        if (
          project.coordinatorProvider === existing.id ||
          project.availableProviders?.includes(existing.id) ||
          usedInRoles
        ) {
          refProjectNames.push(project.archivedAt ? `${project.name}(已归档)` : project.name);
        }
      }

      if (refStrategyNames.length > 0 || refProjectNames.length > 0) {
        const parts: string[] = [];
        if (refStrategyNames.length > 0) {
          parts.push(`策略：${refStrategyNames.join('、')}`);
        }
        if (refProjectNames.length > 0) {
          parts.push(`项目：${refProjectNames.join('、')}`);
        }
        throw new CommandRejectedError(
          `直连 API 渠道「${existing.name}」(${existing.id}) 仍被引用（${parts.join('；')}），请先解除引用后再删除`,
          'PROVIDER_IN_USE',
        );
      }

      events.push({
        id: nextEventId(),
        timestamp: ctx.now,
        type: 'provider.api.deleted',
        payload: { providerId: existing.id },
      });
      return { events, outboxEffects };
    }
  }
}
