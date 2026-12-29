import {
  applySnapshotEvent,
  createEmptySnapshot,
  type ServerEvent,
} from '@switchboard/contracts';
import type { OrchestratorState } from './types.js';

export function createEmptyState(): OrchestratorState {
  return {
    ...createEmptySnapshot(),
    strategies: {},
    customAcpProviders: {},
    apiProviders: {},
  };
}

export function applyEvent(state: OrchestratorState, event: ServerEvent): OrchestratorState {
  const projected = applySnapshotEvent(state, event);
  return {
    ...projected,
    strategies: projected.strategies ?? {},
    customAcpProviders: projected.customAcpProviders ?? {},
    apiProviders: projected.apiProviders ?? {},
    latestSeq: Math.max(state.latestSeq, event.seq),
  };
}
