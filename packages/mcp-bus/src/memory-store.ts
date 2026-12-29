import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentRole } from '@switchboard/contracts';

export class CasConflictError extends Error {
  readonly code = 'CAS_CONFLICT';

  constructor(
    message: string,
    public readonly details: {
      currentVersion?: number;
      currentHash?: string;
      expectedVersion?: number;
      expectedHash?: string;
    },
  ) {
    super(message);
    this.name = 'CasConflictError';
  }
}

export type MemoryKind = 'memory' | 'handoff';

export interface MemoryDocumentMeta {
  id: string;
  slug: string;
  topic: string;
  kind: MemoryKind;
  projectId: string;
  runId?: string;
  taskId?: string;
  filePath: string;
  version: number;
  contentHash: string;
  updatedByRole?: AgentRole;
  updatedBySessionId?: string;
  mirroredToRepo: boolean;
  updatedAt: string;
}

export interface MemoryDocument extends MemoryDocumentMeta {
  content: string;
}

export interface MarkdownMemoryStoreOptions {
  rootDir?: string;
  repoPathResolver?: (projectId: string) => string | undefined;
}

export interface MemoryListInput {
  projectId: string;
  runId?: string;
  includeContent?: boolean;
}

export interface MemoryReadInput {
  projectId: string;
  slug: string;
  runId?: string;
  taskId?: string;
  kind?: MemoryKind;
}

export interface MemoryWriteInput {
  projectId: string;
  slug: string;
  content: string;
  topic?: string;
  kind?: MemoryKind;
  runId?: string;
  taskId?: string;
  expectedVersion?: number;
  expectedHash?: string;
  updatedByRole?: AgentRole;
  updatedBySessionId?: string;
  syncMemoryToRepo?: boolean;
  repoPath?: string;
}

export function resolveDefaultMemoryRoot(): string {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Switchboard');
}

export function sanitizeSlug(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    throw new Error(`Invalid memory slug: ${JSON.stringify(raw)}`);
  }
  if (/[\\/\0<>:"|?*]/u.test(trimmed)) {
    throw new Error(`Memory slug must not contain path separators or reserved chars: ${raw}`);
  }
  const cleaned = trimmed
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid memory slug after sanitization: ${raw}`);
  }
  return cleaned;
}

function ensureInsideDir(baseDir: string, targetPath: string): void {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  if (rel !== '' && (rel.startsWith('..') || path.isAbsolute(rel))) {
    throw new Error(`Path escapes base directory: ${targetPath}`);
  }
}

function hashContent(content: string): string {
  return `sha256:${crypto.createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

function normalizeHash(hash: string): string {
  return hash.replace(/^sha256:/i, '').toLowerCase();
}

function serializeFrontmatter(fields: Record<string, string | number | boolean | undefined>): string {
  const lines: string[] = ['---'];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    lines.push(`${key}: ${typeof value === 'number' ? String(value) : JSON.stringify(value)}`);
  }
  lines.push('---');
  return lines.join('\n');
}

function parseFrontmatter(raw: string): { fields: Record<string, string | number | boolean>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(raw);
  if (!match) {
    return { fields: {}, body: raw };
  }
  const fields: Record<string, string | number | boolean> = {};
  for (const line of match[1]!.split(/\r?\n/u)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const valueRaw = line.slice(idx + 1).trim();
    try {
      const parsed: unknown = JSON.parse(valueRaw);
      if (typeof parsed === 'string' || typeof parsed === 'number' || typeof parsed === 'boolean') {
        fields[key] = parsed;
      }
    } catch {
      if (valueRaw) fields[key] = valueRaw;
    }
  }
  let body = raw.slice(match[0].length);
  if (body.startsWith('\r\n')) body = body.slice(2);
  else if (body.startsWith('\n')) body = body.slice(1);
  return { fields, body };
}

export class MarkdownMemoryStore {
  readonly rootDir: string;
  private readonly repoPathResolver?: (projectId: string) => string | undefined;
  private readonly fileLocks = new Map<string, Promise<unknown>>();

  constructor(options: MarkdownMemoryStoreOptions = {}) {
    this.rootDir = options.rootDir ?? resolveDefaultMemoryRoot();
    this.repoPathResolver = options.repoPathResolver;
  }

  memoryDir(projectId: string): string {
    const dir = path.resolve(this.rootDir, 'projects', sanitizeSlug(projectId), 'memory');
    ensureInsideDir(this.rootDir, dir);
    return dir;
  }

  handoffDir(projectId: string, runId: string): string {
    const dir = path.resolve(
      this.rootDir,
      'projects',
      sanitizeSlug(projectId),
      'runs',
      sanitizeSlug(runId),
      'handoffs',
    );
    ensureInsideDir(this.rootDir, dir);
    return dir;
  }

  private targetFilePath(input: {
    projectId: string;
    slug: string;
    kind?: MemoryKind;
    runId?: string;
  }): { filePath: string; slug: string; kind: MemoryKind } {
    const kind: MemoryKind = input.kind ?? 'memory';
    const slug = sanitizeSlug(input.slug);
    if (kind === 'handoff') {
      if (!input.runId) {
        throw new Error('runId is required for handoff documents');
      }
      const dir = this.handoffDir(input.projectId, input.runId);
      const filePath = path.join(dir, `${slug}.md`);
      ensureInsideDir(dir, filePath);
      return { filePath, slug, kind };
    }
    const dir = this.memoryDir(input.projectId);
    const filePath = path.join(dir, `${slug}.md`);
    ensureInsideDir(dir, filePath);
    return { filePath, slug, kind };
  }

  private async withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.fileLocks.get(filePath) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.fileLocks.set(filePath, next);
    try {
      return await next;
    } finally {
      if (this.fileLocks.get(filePath) === next) {
        this.fileLocks.delete(filePath);
      }
    }
  }

  private async loadDoc(filePath: string): Promise<MemoryDocument | null> {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    const { fields, body } = parseFrontmatter(raw);
    return {
      id: typeof fields.id === 'string' ? fields.id : path.basename(filePath, '.md'),
      slug: path.basename(filePath, '.md'),
      topic: typeof fields.topic === 'string' ? fields.topic : path.basename(filePath, '.md'),
      kind: fields.kind === 'handoff' ? 'handoff' : 'memory',
      projectId: typeof fields.projectId === 'string' ? fields.projectId : '',
      ...(typeof fields.runId === 'string' ? { runId: fields.runId } : {}),
      ...(typeof fields.taskId === 'string' ? { taskId: fields.taskId } : {}),
      filePath,
      version: typeof fields.version === 'number' ? fields.version : 1,
      contentHash:
        typeof fields.contentHash === 'string' ? fields.contentHash : hashContent(body),
      ...(typeof fields.updatedByRole === 'string'
        ? { updatedByRole: fields.updatedByRole as AgentRole }
        : {}),
      ...(typeof fields.updatedBySessionId === 'string'
        ? { updatedBySessionId: fields.updatedBySessionId }
        : {}),
      mirroredToRepo: fields.mirroredToRepo === true || fields.mirroredToRepo === 'true' || fields.mirroredToRepo === 1,
      updatedAt: typeof fields.updatedAt === 'string' ? fields.updatedAt : new Date().toISOString(),
      content: body,
    };
  }

  async list(input: MemoryListInput): Promise<MemoryDocument[]> {
    const dir = this.memoryDir(input.projectId);
    const results: MemoryDocument[] = [];
    await this.collectFromDir(dir, results, input.includeContent ?? false, input.projectId, 'memory');

    if (input.runId) {
      const runDirs = [this.handoffDir(input.projectId, input.runId)];
      for (const hDir of runDirs) {
        await this.collectFromDir(hDir, results, input.includeContent ?? false, input.projectId, 'handoff');
      }
    }
    results.sort((a, b) => a.filePath.localeCompare(b.filePath));
    return results;
  }

  private async collectFromDir(
    dir: string,
    out: MemoryDocument[],
    includeContent: boolean,
    projectId: string,
    kind: MemoryKind,
  ): Promise<void> {
    let entries: string[];
    try {
      entries = (await fs.readdir(dir)).filter((f) => f.endsWith('.md'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const file of entries) {
      const doc = await this.loadDoc(path.join(dir, file));
      if (!doc) continue;
      doc.projectId = projectId;
      doc.kind = kind;
      if (!includeContent) {
        doc.content = '';
      }
      out.push(doc);
    }
  }

  async listHandoffs(
    projectId: string,
    runId: string,
    options?: { includeContent?: boolean },
  ): Promise<MemoryDocument[]> {
    const dir = this.handoffDir(projectId, runId);
    const out: MemoryDocument[] = [];
    await this.collectFromDir(dir, out, options?.includeContent ?? false, projectId, 'handoff');
    out.sort((a, b) => a.slug.localeCompare(b.slug));
    return out;
  }

  async deleteMemory(input: {
    projectId: string;
    slug: string;
    syncMemoryToRepo?: boolean;
    repoPath?: string;
  }): Promise<{ deleted: boolean; slug?: string }> {
    const { filePath, slug } = this.targetFilePath({
      projectId: input.projectId,
      slug: input.slug,
      kind: 'memory',
    });
    return this.withFileLock(filePath, async () => {
      try {
        await fs.unlink(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { deleted: false };
        }
        throw err;
      }
      if (input.syncMemoryToRepo === true && input.repoPath) {
        const repoCollabDir = path.resolve(input.repoPath, '.agent-collab', 'memory');
        const mirrorPath = path.join(repoCollabDir, `${slug}.md`);
        ensureInsideDir(repoCollabDir, mirrorPath);
        await fs.rm(mirrorPath, { force: true }).catch(() => undefined);
      }
      return { deleted: true, slug };
    });
  }

  async mirrorAllToRepo(input: {
    projectId: string;
    repoPath: string;
  }): Promise<{ mirroredCount: number; files: string[] }> {
    const repoCollabDir = path.resolve(input.repoPath, '.agent-collab', 'memory');
    ensureInsideDir(input.repoPath, repoCollabDir);
    const memories = await this.list({ projectId: input.projectId, includeContent: true });
    const files: string[] = [];
    for (const item of memories) {
      if (item.kind !== 'memory') continue;
      const filePath = path.join(this.memoryDir(input.projectId), `${item.slug}.md`);
      ensureInsideDir(this.memoryDir(input.projectId), filePath);
      const mirrorPath = path.join(repoCollabDir, `${item.slug}.md`);
      ensureInsideDir(repoCollabDir, mirrorPath);
      await this.withFileLock(filePath, async () => {
        const doc = (await this.loadDoc(filePath)) ?? item;
        const frontmatter = serializeFrontmatter({
          id: doc.id,
          projectId: doc.projectId || input.projectId,
          topic: doc.topic,
          kind: 'memory',
          ...(doc.runId ? { runId: doc.runId } : {}),
          ...(doc.taskId ? { taskId: doc.taskId } : {}),
          version: doc.version,
          contentHash: doc.contentHash,
          ...(doc.updatedByRole ? { updatedByRole: doc.updatedByRole } : {}),
          ...(doc.updatedBySessionId ? { updatedBySessionId: doc.updatedBySessionId } : {}),
          mirroredToRepo: true,
          updatedAt: doc.updatedAt,
        });
        const fileBody = `${frontmatter}\n\n${doc.content}`;
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, fileBody, 'utf8');
        await fs.mkdir(repoCollabDir, { recursive: true });
        await fs.writeFile(mirrorPath, fileBody, 'utf8');
      });
      files.push(mirrorPath);
    }
    return { mirroredCount: files.length, files };
  }

  async read(input: MemoryReadInput): Promise<MemoryDocument | null> {
    const { filePath } = this.targetFilePath({
      projectId: input.projectId,
      slug: input.slug,
      kind: input.kind ?? 'memory',
      runId: input.runId,
    });
    const doc = await this.loadDoc(filePath);
    if (doc) {
      doc.projectId = input.projectId;
    }
    return doc;
  }

  async writeMemory(input: MemoryWriteInput): Promise<MemoryDocument> {
    return this.write({ ...input, kind: input.kind ?? 'memory' });
  }

  async writeHandoff(
    input: Omit<MemoryWriteInput, 'kind' | 'runId'> & { runId: string },
  ): Promise<MemoryDocument> {
    const slug = input.taskId ?? input.slug;
    return this.write({ ...input, slug, kind: 'handoff', runId: input.runId });
  }

  async write(input: MemoryWriteInput): Promise<MemoryDocument> {
    const { filePath, slug, kind } = this.targetFilePath({
      projectId: input.projectId,
      slug: input.slug,
      kind: input.kind,
      runId: input.runId,
    });

    return this.withFileLock(filePath, async () => {
      const existing = await this.loadDoc(filePath);
      const expectedVersion = input.expectedVersion;
      const expectedHash = input.expectedHash;

      if (!existing) {
        if ((expectedVersion !== undefined && expectedVersion !== 0) || expectedHash !== undefined) {
          throw new CasConflictError(
            `CAS conflict for ${filePath}: document does not exist yet`,
            {
              expectedVersion,
              expectedHash,
            },
          );
        }
      } else {
        if (expectedVersion !== undefined && expectedVersion !== existing.version) {
          throw new CasConflictError(
            `CAS version conflict for ${filePath}: expected version ${expectedVersion}, current version is ${existing.version}. Please memory_read latest and retry.`,
            {
              currentVersion: existing.version,
              currentHash: existing.contentHash,
              expectedVersion,
            },
          );
        }
        if (expectedHash !== undefined && normalizeHash(expectedHash) !== normalizeHash(existing.contentHash)) {
          throw new CasConflictError(
            `CAS hash conflict for ${filePath}: expected hash ${expectedHash}, current hash is ${existing.contentHash}. Please memory_read latest and retry.`,
            {
              currentVersion: existing.version,
              currentHash: existing.contentHash,
              expectedHash,
            },
          );
        }
      }

      const version = (existing?.version ?? 0) + 1;
      const id = existing?.id ?? crypto.randomUUID();
      const updatedAt = new Date().toISOString();
      const contentHash = hashContent(input.content);
      const topic = input.topic ?? existing?.topic ?? slug;
      const resolvedTaskId = kind === 'handoff' ? (input.taskId ?? slug) : input.taskId;

      let mirroredToRepo = false;
      const syncToRepo = input.syncMemoryToRepo === true;
      let mirrorPath: string | undefined;
      if (syncToRepo) {
        const repoPath = input.repoPath ?? this.repoPathResolver?.(input.projectId);
        if (!repoPath) {
          throw new Error(
            'syncMemoryToRepo is true but no repoPath was provided or resolved for project',
          );
        }
        const repoCollabDir = path.resolve(
          repoPath,
          '.agent-collab',
          kind === 'handoff' ? 'handoffs' : 'memory',
        );
        mirrorPath = path.join(repoCollabDir, `${slug}.md`);
        ensureInsideDir(repoCollabDir, mirrorPath);
        mirroredToRepo = true;
      }

      const frontmatter = serializeFrontmatter({
        id,
        projectId: input.projectId,
        topic,
        kind,
        ...(input.runId ? { runId: input.runId } : {}),
        ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
        version,
        contentHash,
        ...(input.updatedByRole ? { updatedByRole: input.updatedByRole } : {}),
        ...(input.updatedBySessionId ? { updatedBySessionId: input.updatedBySessionId } : {}),
        mirroredToRepo,
        updatedAt,
      });
      const fileBody = `${frontmatter}\n\n${input.content}`;

      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, fileBody, 'utf8');

      if (syncToRepo && mirrorPath) {
        await fs.mkdir(path.dirname(mirrorPath), { recursive: true });
        await fs.writeFile(mirrorPath, fileBody, 'utf8');
      }

      return {
        id,
        slug,
        topic,
        kind,
        projectId: input.projectId,
        ...(input.runId ? { runId: input.runId } : existing?.runId ? { runId: existing.runId } : {}),
        ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
        filePath,
        version,
        contentHash,
        ...(input.updatedByRole ? { updatedByRole: input.updatedByRole } : {}),
        ...(input.updatedBySessionId ? { updatedBySessionId: input.updatedBySessionId } : {}),
        mirroredToRepo,
        updatedAt,
        content: input.content,
      };
    });
  }
}
