import type { CollaborationStrategy, Project, RoleBindings } from './entities.js';
import type { CliProviderId } from './enums.js';

/**
 * 判断引擎是否可作为总控 CLI 使用（纯静态判定）。
 * 排除客户端桥接（trae），内置 ACP、`custom-acp:*`、`api:*` 默认允许；
 * 若服务端存在实时健康态（如 `claude`/`codex` 当前处于 `headless-cli`），由 UI 与运行时结合 `supportsCoordinator` 进一步校验与提示。
 */
export function isCoordinatorCapableProvider(
  providerId: CliProviderId,
): providerId is Exclude<CliProviderId, 'trae'> {
  return providerId !== 'trae';
}

/**
 * 纯函数：根据项目绑定的 `strategyId` 动态解析生效的项目视图。
 * - 若 `project.strategyId` 命中 `strategies[project.strategyId]`，实时覆写策略控制字段并派生同步的 `roleBindings`，
 *   同时完整保留项目自身的仓库级字段（`verifyCommands`、`syncMemoryToRepo`、`commandWhitelist`、`githubRepo`、`linearTeamId` 等）。
 * - 若未绑定或未命中策略（兼容旧项目），原样返回 `project`。
 */
export function resolveEffectiveProject(
  project: Project,
  strategies?: Record<string, CollaborationStrategy>,
): Project {
  if (!project.strategyId || !strategies) {
    return project;
  }
  const strategy = strategies[project.strategyId];
  if (!strategy) {
    return project;
  }

  const availableProviders: CliProviderId[] = strategy.availableProviders.includes(
    strategy.coordinatorProvider,
  )
    ? [...strategy.availableProviders]
    : [strategy.coordinatorProvider, ...strategy.availableProviders];

  const defaultWorkerProvider: CliProviderId =
    availableProviders[0] ?? strategy.coordinatorProvider;

  const roleBindings: RoleBindings = {
    COORDINATOR: {
      providerId: strategy.coordinatorProvider,
      ...(strategy.coordinatorModel ? { model: strategy.coordinatorModel } : {}),
      ...(strategy.coordinatorEffort ? { effort: strategy.coordinatorEffort } : {}),
    },
    WORKER: { providerId: defaultWorkerProvider },
    REVIEWER: { providerId: strategy.coordinatorProvider },
    ...(project.roleBindings.CONFLICT_RESOLVER &&
    availableProviders.includes(project.roleBindings.CONFLICT_RESOLVER.providerId)
      ? { CONFLICT_RESOLVER: project.roleBindings.CONFLICT_RESOLVER }
      : {}),
  };

  const resolved: Project = {
    ...project,
    coordinatorProvider: strategy.coordinatorProvider,
    availableProviders,
    permissionMode: strategy.permissionMode,
    autoApprovePlan: strategy.autoApprovePlan,
    roleBindings,
  };

  if (strategy.coordinatorModel) {
    resolved.coordinatorModel = strategy.coordinatorModel;
  } else {
    delete resolved.coordinatorModel;
  }

  if (strategy.coordinatorEffort) {
    resolved.coordinatorEffort = strategy.coordinatorEffort;
  } else {
    delete resolved.coordinatorEffort;
  }

  if (strategy.allowedModelsByProvider) {
    resolved.allowedModelsByProvider = strategy.allowedModelsByProvider;
  } else {
    delete resolved.allowedModelsByProvider;
  }

  return resolved;
}
