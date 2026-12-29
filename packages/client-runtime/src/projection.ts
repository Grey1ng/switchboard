import {
  applySnapshotEvent,
  createEmptySnapshot,
  type ServerEvent,
  type SnapshotResponse,
} from '@switchboard/contracts';

export { createEmptySnapshot };

/**
 * 纯函数：将一条持久化服务端事件投影到本地快照，返回新对象（未命中则原样返回）。
 * 注意：`agent.streamUpdate` 属于瞬态流帧，绝不进入状态投影，也绝不推进 lastSeq。
 */
export function projectEvent(snapshot: SnapshotResponse, event: ServerEvent): SnapshotResponse {
  if (event.type === 'agent.streamUpdate') return snapshot;
  return applySnapshotEvent(snapshot, event);
}
