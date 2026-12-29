import type { OutboxEffect } from '../orchestrator/index.js';
import type { EventSink, OutboxRecord } from './event-sink.js';

export type OutboxHandler = (record: OutboxRecord) => Promise<void> | void;
export type OutboxHandlerMap = Partial<Record<OutboxEffect['type'], OutboxHandler>>;

function isDatabaseClosedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ERR_INVALID_STATE') return true;
  return /database is not open/iu.test(err.message);
}

export class OutboxRunner {
  private draining = false;
  private drainAgain = false;
  private stopped = false;
  private activeDrainPromise: Promise<number> | null = null;

  constructor(
    private readonly sink: EventSink,
    private readonly handlers: OutboxHandlerMap = {},
  ) {}

  /**
   * Resets any PROCESSING outbox rows left over from a previous crash back to PENDING,
   * then drains all pending outbox items sequentially and idempotently.
   */
  async recoverAndDrain(): Promise<number> {
    if (this.stopped) return 0;
    try {
      this.sink.resetInFlightOutbox();
    } catch (err) {
      if (this.stopped || isDatabaseClosedError(err)) {
        return 0;
      }
      throw err;
    }
    return this.drain();
  }

  /**
   * Stops accepting new drains and waits for any in-flight drain loop to finish cleanly
   * before SQLite is closed.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.drainAgain = false;
    await this.activeDrainPromise?.catch(() => undefined);
  }

  async drain(): Promise<number> {
    if (this.stopped) {
      return 0;
    }
    if (this.draining) {
      this.drainAgain = true;
      return 0;
    }
    this.draining = true;
    const runPromise = this.runDrainLoop().finally(() => {
      this.draining = false;
      if (this.activeDrainPromise === runPromise) {
        this.activeDrainPromise = null;
      }
      // 修复微任务边界丢失唤醒竞态：循环已退出但 draining 尚未复位的窗口内到达的 drain() 会置位 drainAgain，
      // 必须在复位后立即重新调度，否则新入队的 outbox 会永久滞留 PENDING。
      if (this.drainAgain && !this.stopped) {
        this.drainAgain = false;
        void this.drain().catch(() => undefined);
      }
    });
    this.activeDrainPromise = runPromise;
    return runPromise;
  }

  private async runDrainLoop(): Promise<number> {
    let processed = 0;

    do {
      if (this.stopped) break;
      this.drainAgain = false;
      while (!this.stopped) {
        let record: OutboxRecord | null;
        try {
          record = this.sink.claimNextPendingOutbox();
        } catch (err) {
          if (this.stopped || isDatabaseClosedError(err)) {
            return processed;
          }
          throw err;
        }
        if (!record) {
          break;
        }
        const handler = this.handlers[record.effectType];
        try {
          if (handler) {
            await handler(record);
          }
          if (this.stopped) {
            return processed;
          }
          try {
            this.sink.markOutboxCompleted(record.id);
            processed += 1;
          } catch (err) {
            if (this.stopped || isDatabaseClosedError(err)) {
              return processed;
            }
            throw err;
          }
        } catch (err) {
          if (this.stopped || isDatabaseClosedError(err)) {
            return processed;
          }
          const message = err instanceof Error ? err.message : String(err);
          try {
            this.sink.markOutboxFailed(record.id, message);
          } catch (markErr) {
            if (this.stopped || isDatabaseClosedError(markErr)) {
              return processed;
            }
            throw markErr;
          }
        }
      }
    } while (this.drainAgain && !this.stopped);

    return processed;
  }
}
