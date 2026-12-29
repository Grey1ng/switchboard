import { useSyncExternalStore } from 'react';
import type { RuntimeState, SwitchboardClientRuntime } from '@switchboard/client-runtime';

export function useRuntimeState(runtime: SwitchboardClientRuntime): RuntimeState {
  return useSyncExternalStore(runtime.subscribe, runtime.getState, runtime.getState);
}
