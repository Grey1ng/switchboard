import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ClientCommandSchema,
  type ApiProviderChannel,
  type ClientCommand,
  type CollaborationStrategy,
  type CustomAcpProvider,
  type ServerEvent,
} from '@switchboard/contracts';
import {
  applyEvent,
  createEmptyState,
  reduceCommand,
  type OrchestratorState,
  type OutboxEffect,
  type ReduceContext,
} from '../orchestrator/index.js';

export interface OutboxRecord {
  id: string;
  eventSeq: number;
  effectType: OutboxEffect['type'];
  dedupeKey: string;
  payload: OutboxEffect;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EventSinkOptions {
  dbPath?: string;
}

export interface CommitOptions {
  ctx?: ReduceContext;
  /** Internal test hook to simulate a mid-transaction crash before COMMIT. */
  failBeforeCommitForTest?: boolean;
}

export interface CommitResult {
  events: ServerEvent[];
  outbox: OutboxRecord[];
  latestSeq: number;
}

export function resolveDefaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Switchboard', 'switchboard.db');
}

export class EventSink {
  private readonly db: DatabaseSync;
  private state: OrchestratorState;

  constructor(options: EventSinkOptions = {}) {
    const dbPath = options.dbPath ?? resolveDefaultDbPath();
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
    this.state = this.loadStateFromProjections();
  }

  getJournalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode;').get() as { journal_mode?: string } | undefined;
    return row?.journal_mode ?? 'unknown';
  }

  getSnapshot(): OrchestratorState {
    return structuredClone(this.state);
  }

  commitCommand(rawCommand: ClientCommand, options: CommitOptions = {}): CommitResult {
    const command = ClientCommandSchema.parse(rawCommand);
    const ctx: ReduceContext = options.ctx ?? {
      now: new Date().toISOString(),
      nextId: () => crypto.randomUUID(),
    };

    const insertEventStmt = this.db.prepare(`
      INSERT INTO events (id, type, project_id, run_id, task_id, payload_json, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertOutboxStmt = this.db.prepare(`
      INSERT OR IGNORE INTO outbox
        (id, event_seq, effect_type, dedupe_key, payload_json, status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)
    `);
    const upsertMetaStmt = this.db.prepare(`
      INSERT INTO meta (key, value) VALUES ('latest_seq', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    const snapshotBefore = this.state;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const reduced = reduceCommand(this.state, command, ctx);
      let workingState = this.state;
      const committedEvents: ServerEvent[] = [];

      for (const unseq of reduced.events) {
        const res = insertEventStmt.run(
          unseq.id,
          unseq.type,
          unseq.projectId ?? null,
          unseq.runId ?? null,
          unseq.taskId ?? null,
          JSON.stringify(unseq.payload),
          unseq.timestamp,
        );
        const seq = Number(res.lastInsertRowid);
        const sequenced = { ...unseq, seq } as ServerEvent;
        workingState = applyEvent(workingState, sequenced);
        this.persistProjection(workingState, sequenced);
        committedEvents.push(sequenced);
      }

      const latestSeq =
        committedEvents.length > 0
          ? committedEvents[committedEvents.length - 1]!.seq
          : workingState.latestSeq;
      upsertMetaStmt.run(String(latestSeq));

      const committedOutbox: OutboxRecord[] = [];
      for (const effect of reduced.outboxEffects) {
        const outboxId = ctx.nextId();
        const result = insertOutboxStmt.run(
          outboxId,
          latestSeq,
          effect.type,
          effect.dedupeKey,
          JSON.stringify(effect),
          ctx.now,
          ctx.now,
        );
        if (Number(result.changes) > 0) {
          committedOutbox.push({
            id: outboxId,
            eventSeq: latestSeq,
            effectType: effect.type,
            dedupeKey: effect.dedupeKey,
            payload: effect,
            status: 'PENDING',
            attempts: 0,
            lastError: null,
            createdAt: ctx.now,
            updatedAt: ctx.now,
          });
        }
      }

      if (options.failBeforeCommitForTest) {
        throw new Error('Simulated transaction failure before commit');
      }

      this.db.exec('COMMIT');
      this.state = workingState;
      return { events: committedEvents, outbox: committedOutbox, latestSeq };
    } catch (err) {
      this.db.exec('ROLLBACK');
      this.state = snapshotBefore;
      throw err;
    }
  }

  listEventsSince(sinceSeq: number): ServerEvent[] {
    const rows = this.db
      .prepare(
        `SELECT seq, id, type, project_id, run_id, task_id, payload_json, timestamp
         FROM events WHERE seq > ? ORDER BY seq ASC`,
      )
      .all(sinceSeq) as Array<{
      seq: number;
      id: string;
      type: string;
      project_id: string | null;
      run_id: string | null;
      task_id: string | null;
      payload_json: string;
      timestamp: string;
    }>;

    return rows.map(
      (row) =>
        ({
          seq: Number(row.seq),
          id: row.id,
          type: row.type,
          projectId: row.project_id ?? undefined,
          runId: row.run_id ?? undefined,
          taskId: row.task_id ?? undefined,
          payload: JSON.parse(row.payload_json),
          timestamp: row.timestamp,
        }) as ServerEvent,
    );
  }

  listOutbox(status?: OutboxRecord['status']): OutboxRecord[] {
    const rows = (
      status
        ? this.db
            .prepare(`SELECT * FROM outbox WHERE status = ? ORDER BY event_seq ASC, created_at ASC`)
            .all(status)
        : this.db.prepare(`SELECT * FROM outbox ORDER BY event_seq ASC, created_at ASC`).all()
    ) as Array<{
      id: string;
      event_seq: number;
      effect_type: OutboxEffect['type'];
      dedupe_key: string;
      payload_json: string;
      status: OutboxRecord['status'];
      attempts: number;
      last_error: string | null;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      eventSeq: Number(r.event_seq),
      effectType: r.effect_type,
      dedupeKey: r.dedupe_key,
      payload: JSON.parse(r.payload_json) as OutboxEffect,
      status: r.status,
      attempts: Number(r.attempts),
      lastError: r.last_error,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  resetInFlightOutbox(now: string = new Date().toISOString()): number {
    const res = this.db
      .prepare(`UPDATE outbox SET status = 'PENDING', updated_at = ? WHERE status = 'PROCESSING'`)
      .run(now);
    return Number(res.changes);
  }

  claimNextPendingOutbox(now: string = new Date().toISOString()): OutboxRecord | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(
          `SELECT * FROM outbox WHERE status = 'PENDING' ORDER BY event_seq ASC, created_at ASC LIMIT 1`,
        )
        .get() as
        | {
            id: string;
            event_seq: number;
            effect_type: OutboxEffect['type'];
            dedupe_key: string;
            payload_json: string;
            status: OutboxRecord['status'];
            attempts: number;
            last_error: string | null;
            created_at: string;
            updated_at: string;
          }
        | undefined;

      if (!row) {
        this.db.exec('COMMIT');
        return null;
      }

      this.db
        .prepare(
          `UPDATE outbox SET status = 'PROCESSING', attempts = attempts + 1, updated_at = ? WHERE id = ?`,
        )
        .run(now, row.id);
      this.db.exec('COMMIT');

      return {
        id: row.id,
        eventSeq: Number(row.event_seq),
        effectType: row.effect_type,
        dedupeKey: row.dedupe_key,
        payload: JSON.parse(row.payload_json) as OutboxEffect,
        status: 'PROCESSING',
        attempts: Number(row.attempts) + 1,
        lastError: row.last_error,
        createdAt: row.created_at,
        updatedAt: now,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  markOutboxCompleted(id: string, now: string = new Date().toISOString()): void {
    this.db
      .prepare(`UPDATE outbox SET status = 'COMPLETED', last_error = NULL, updated_at = ? WHERE id = ?`)
      .run(now, id);
  }

  markOutboxFailed(id: string, errorMessage: string, now: string = new Date().toISOString()): void {
    this.db
      .prepare(`UPDATE outbox SET status = 'FAILED', last_error = ?, updated_at = ? WHERE id = ?`)
      .run(errorMessage, now, id);
  }

  /** Internal test helper to simulate a process crash while an outbox record is PROCESSING. */
  markOutboxProcessingForTest(id: string): void {
    this.db
      .prepare(`UPDATE outbox SET status = 'PROCESSING', attempts = attempts + 1 WHERE id = ?`)
      .run(id);
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        type TEXT NOT NULL,
        project_id TEXT,
        run_id TEXT,
        task_id TEXT,
        payload_json TEXT NOT NULL,
        timestamp TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        event_seq INTEGER NOT NULL,
        effect_type TEXT NOT NULL,
        dedupe_key TEXT UNIQUE NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, event_seq);

      CREATE TABLE IF NOT EXISTS proj_projects (id TEXT PRIMARY KEY, data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proj_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proj_tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proj_sessions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proj_approvals (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proj_review_cycles (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proj_checkpoints (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proj_diff_comments (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proj_shared_memories (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proj_coordinator_turns (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_coord_turns_run ON proj_coordinator_turns(run_id);
      CREATE TABLE IF NOT EXISTS strategies (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS custom_acp_providers (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS api_providers (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
    `);
  }

  private persistProjection(state: OrchestratorState, event: ServerEvent): void {
    switch (event.type) {
      case 'project.created':
      case 'project.whitelistUpdated':
      case 'project.memorySyncUpdated':
      case 'project.integrationsUpdated':
      case 'project.configUpdated':
      case 'project.archived': {
        const pid =
          event.type === 'project.created'
            ? event.payload.project.id
            : event.payload.projectId;
        const proj = state.projects[pid];
        if (proj) {
          this.db
            .prepare(
              `INSERT INTO proj_projects (id, data_json) VALUES (?, ?)
               ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json`,
            )
            .run(proj.id, JSON.stringify(proj));
        }
        break;
      }
      case 'run.created':
      case 'run.coordinatorConfigUpdated':
      case 'run.statusChanged':
      case 'run.prUpdated':
      case 'run.archived': {
        const rid = event.type === 'run.created' ? event.payload.run.id : event.payload.runId;
        const run = state.runs[rid];
        if (run) {
          this.db
            .prepare(
              `INSERT INTO proj_runs (id, project_id, data_json) VALUES (?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, data_json = excluded.data_json`,
            )
            .run(run.id, run.projectId, JSON.stringify(run));
        }
        break;
      }
      case 'task.created':
      case 'task.statusChanged':
      case 'task.dependenciesUpdated':
      case 'task.clarificationRequested':
      case 'task.clarificationEscalated':
      case 'task.clarificationAnswered':
      case 'task.escalated': {
        const tid = event.type === 'task.created' ? event.payload.task.id : event.payload.taskId;
        const task = state.tasks[tid];
        if (task) {
          this.db
            .prepare(
              `INSERT INTO proj_tasks (id, run_id, data_json) VALUES (?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id, data_json = excluded.data_json`,
            )
            .run(task.id, task.runId, JSON.stringify(task));
        }
        break;
      }
      case 'approval.created':
      case 'approval.resolved': {
        const aid =
          event.type === 'approval.created'
            ? event.payload.approval.id
            : event.payload.approvalId;
        const approval = state.approvals[aid];
        if (approval) {
          this.db
            .prepare(
              `INSERT INTO proj_approvals (id, run_id, data_json) VALUES (?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id, data_json = excluded.data_json`,
            )
            .run(approval.id, approval.runId, JSON.stringify(approval));
        }
        break;
      }
      case 'reviewCycle.recorded': {
        const rc = event.payload.reviewCycle;
        this.db
          .prepare(
            `INSERT INTO proj_review_cycles (id, task_id, data_json) VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET task_id = excluded.task_id, data_json = excluded.data_json`,
          )
          .run(rc.id, rc.taskId, JSON.stringify(rc));
        break;
      }
      case 'checkpoint.created': {
        const cp = event.payload.checkpoint;
        this.db
          .prepare(
            `INSERT INTO proj_checkpoints (id, run_id, data_json) VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id, data_json = excluded.data_json`,
          )
          .run(cp.id, cp.runId, JSON.stringify(cp));
        break;
      }
      case 'checkpoint.rolledBack': {
        const cp = event.payload.backupCheckpoint;
        this.db
          .prepare(
            `INSERT INTO proj_checkpoints (id, run_id, data_json) VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id, data_json = excluded.data_json`,
          )
          .run(cp.id, cp.runId, JSON.stringify(cp));
        const upsertTask = this.db.prepare(
          `INSERT INTO proj_tasks (id, run_id, data_json) VALUES (?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id, data_json = excluded.data_json`,
        );
        for (const taskId of Object.keys(event.payload.restoredStatuses)) {
          const task = state.tasks[taskId];
          if (task) {
            upsertTask.run(task.id, task.runId, JSON.stringify(task));
          }
        }
        const run = state.runs[event.payload.runId];
        if (run) {
          this.db
            .prepare(
              `INSERT INTO proj_runs (id, project_id, data_json) VALUES (?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, data_json = excluded.data_json`,
            )
            .run(run.id, run.projectId, JSON.stringify(run));
        }
        break;
      }
      case 'diffComment.added': {
        const dc = event.payload.comment;
        this.db
          .prepare(
            `INSERT INTO proj_diff_comments (id, task_id, data_json) VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET task_id = excluded.task_id, data_json = excluded.data_json`,
          )
          .run(dc.id, dc.taskId, JSON.stringify(dc));
        break;
      }
      case 'diffComment.dispatched': {
        for (const id of event.payload.commentIds) {
          const dc = state.diffComments[id];
          if (dc) {
            this.db
              .prepare(
                `INSERT INTO proj_diff_comments (id, task_id, data_json) VALUES (?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET task_id = excluded.task_id, data_json = excluded.data_json`,
              )
              .run(dc.id, dc.taskId, JSON.stringify(dc));
          }
        }
        break;
      }
      case 'coordinator.turnStarted':
      case 'coordinator.turnFinished': {
        const turn = event.payload.turn;
        this.db
          .prepare(
            `INSERT INTO proj_coordinator_turns (id, run_id, data_json) VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id, data_json = excluded.data_json`,
          )
          .run(turn.id, turn.runId, JSON.stringify(turn));
        break;
      }
      case 'run.deleted': {
        const { runId, deletedTaskIds } = event.payload;
        const taskRows = this.db
          .prepare(`SELECT id FROM proj_tasks WHERE run_id = ?`)
          .all(runId) as Array<{ id: string }>;
        const taskIds = [...new Set([...deletedTaskIds, ...taskRows.map((r) => r.id)])];
        this.db.prepare(`DELETE FROM proj_runs WHERE id = ?`).run(runId);
        this.deleteRowsByColumn('proj_tasks', 'id', taskIds);
        this.db.prepare(`DELETE FROM proj_tasks WHERE run_id = ?`).run(runId);
        this.db.prepare(`DELETE FROM proj_sessions WHERE run_id = ?`).run(runId);
        this.db.prepare(`DELETE FROM proj_approvals WHERE run_id = ?`).run(runId);
        this.db.prepare(`DELETE FROM proj_checkpoints WHERE run_id = ?`).run(runId);
        this.db.prepare(`DELETE FROM proj_coordinator_turns WHERE run_id = ?`).run(runId);
        this.deleteRowsByColumn('proj_review_cycles', 'task_id', taskIds);
        this.deleteRowsByColumn('proj_diff_comments', 'task_id', taskIds);
        break;
      }
      case 'project.deleted': {
        const { projectId, deletedRunIds, deletedTaskIds } = event.payload;
        const projectRunRows = this.db
          .prepare(`SELECT id FROM proj_runs WHERE project_id = ?`)
          .all(projectId) as Array<{ id: string }>;
        const runIds = [...new Set([...deletedRunIds, ...projectRunRows.map((r) => r.id)])];
        const taskRows = runIds.flatMap(
          (rid) =>
            this.db.prepare(`SELECT id FROM proj_tasks WHERE run_id = ?`).all(rid) as Array<{
              id: string;
            }>,
        );
        const taskIds = [...new Set([...deletedTaskIds, ...taskRows.map((r) => r.id)])];
        this.db.prepare(`DELETE FROM proj_projects WHERE id = ?`).run(projectId);
        this.db.prepare(`DELETE FROM proj_runs WHERE project_id = ?`).run(projectId);
        this.deleteRowsByColumn('proj_runs', 'id', runIds);
        this.deleteRowsByColumn('proj_tasks', 'id', taskIds);
        this.deleteRowsByColumn('proj_sessions', 'run_id', runIds);
        this.deleteRowsByColumn('proj_approvals', 'run_id', runIds);
        this.deleteRowsByColumn('proj_checkpoints', 'run_id', runIds);
        this.deleteRowsByColumn('proj_coordinator_turns', 'run_id', runIds);
        this.deleteRowsByColumn('proj_review_cycles', 'task_id', taskIds);
        this.deleteRowsByColumn('proj_diff_comments', 'task_id', taskIds);
        this.db.prepare(`DELETE FROM proj_shared_memories WHERE project_id = ?`).run(projectId);
        break;
      }
      case 'strategy.created':
      case 'strategy.updated': {
        const upsertStrategy = this.db.prepare(
          `INSERT INTO strategies (id, json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
        );
        if (event.payload.strategy.isDefault) {
          for (const strategy of Object.values(state.strategies)) {
            upsertStrategy.run(strategy.id, JSON.stringify(strategy), strategy.updatedAt);
          }
        } else {
          const strategy = state.strategies[event.payload.strategy.id];
          if (strategy) {
            upsertStrategy.run(strategy.id, JSON.stringify(strategy), strategy.updatedAt);
          }
        }
        break;
      }
      case 'strategy.deleted': {
        this.db.prepare(`DELETE FROM strategies WHERE id = ?`).run(event.payload.strategyId);
        if (event.payload.promotedDefaultId) {
          const promoted = state.strategies[event.payload.promotedDefaultId];
          if (promoted) {
            this.db
              .prepare(
                `INSERT INTO strategies (id, json, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
              )
              .run(promoted.id, JSON.stringify(promoted), promoted.updatedAt);
          }
        }
        break;
      }
      case 'strategy.defaultChanged': {
        const upsertStrategy = this.db.prepare(
          `INSERT INTO strategies (id, json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
        );
        for (const strategy of Object.values(state.strategies)) {
          upsertStrategy.run(strategy.id, JSON.stringify(strategy), strategy.updatedAt);
        }
        break;
      }
      case 'provider.customAcp.upserted': {
        const provider = event.payload.provider;
        this.db
          .prepare(
            `INSERT INTO custom_acp_providers (id, json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
          )
          .run(provider.id, JSON.stringify(provider), provider.updatedAt);
        break;
      }
      case 'provider.customAcp.deleted': {
        this.db
          .prepare(`DELETE FROM custom_acp_providers WHERE id = ?`)
          .run(event.payload.providerId);
        break;
      }
      case 'provider.api.upserted': {
        const provider = event.payload.provider;
        this.db
          .prepare(
            `INSERT INTO api_providers (id, json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
          )
          .run(provider.id, JSON.stringify(provider), provider.updatedAt);
        break;
      }
      case 'provider.api.deleted': {
        this.db
          .prepare(`DELETE FROM api_providers WHERE id = ?`)
          .run(event.payload.providerId);
        break;
      }
      case 'agent.streamUpdate':
        break;
    }
  }

  private deleteRowsByColumn(
    table:
      | 'proj_tasks'
      | 'proj_sessions'
      | 'proj_approvals'
      | 'proj_checkpoints'
      | 'proj_coordinator_turns'
      | 'proj_review_cycles'
      | 'proj_diff_comments'
      | 'proj_runs',
    column: 'id' | 'run_id' | 'task_id',
    values: string[],
  ): void {
    if (values.length === 0) return;
    const placeholders = values.map(() => '?').join(', ');
    this.db
      .prepare(`DELETE FROM ${table} WHERE ${column} IN (${placeholders})`)
      .run(...values);
  }

  private loadStateFromProjections(): OrchestratorState {
    const state = createEmptyState();
    const metaRow = this.db
      .prepare(`SELECT value FROM meta WHERE key = 'latest_seq'`)
      .get() as { value?: string } | undefined;
    state.latestSeq = metaRow?.value ? Number(metaRow.value) : 0;

    const loadMap = <T>(table: string): Record<string, T> => {
      const rows = this.db.prepare(`SELECT id, data_json FROM ${table}`).all() as Array<{
        id: string;
        data_json: string;
      }>;
      const result: Record<string, T> = {};
      for (const row of rows) {
        result[row.id] = JSON.parse(row.data_json) as T;
      }
      return result;
    };

    state.projects = loadMap('proj_projects');
    state.runs = loadMap('proj_runs');
    state.tasks = loadMap('proj_tasks');
    state.sessions = loadMap('proj_sessions');
    state.approvals = loadMap('proj_approvals');
    state.reviewCycles = loadMap('proj_review_cycles');
    state.checkpoints = loadMap('proj_checkpoints');
    state.diffComments = loadMap('proj_diff_comments');
    state.sharedMemories = loadMap('proj_shared_memories');
    state.coordinatorTurns = loadMap('proj_coordinator_turns');

    const strategyRows = this.db
      .prepare(`SELECT id, json FROM strategies`)
      .all() as Array<{ id: string; json: string }>;
    const strategies: Record<string, CollaborationStrategy> = {};
    for (const row of strategyRows) {
      strategies[row.id] = JSON.parse(row.json) as CollaborationStrategy;
    }
    state.strategies = strategies;

    const customAcpRows = this.db
      .prepare(`SELECT id, json FROM custom_acp_providers`)
      .all() as Array<{ id: string; json: string }>;
    const customAcpProviders: Record<string, CustomAcpProvider> = {};
    for (const row of customAcpRows) {
      customAcpProviders[row.id] = JSON.parse(row.json) as CustomAcpProvider;
    }
    state.customAcpProviders = customAcpProviders;

    const apiProviderRows = this.db
      .prepare(`SELECT id, json FROM api_providers`)
      .all() as Array<{ id: string; json: string }>;
    const apiProviders: Record<string, ApiProviderChannel> = {};
    for (const row of apiProviderRows) {
      apiProviders[row.id] = JSON.parse(row.json) as ApiProviderChannel;
    }
    state.apiProviders = apiProviders;

    return state;
  }
}
