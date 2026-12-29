import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  LeaderboardSnapshotSchema,
  type LeaderboardEntry,
  type LeaderboardSnapshot,
} from '@switchboard/contracts';

export const AIHOT_CODING_LEADERBOARD_URL =
  'https://aihot.news/leaderboard/category/coding.md';
export const DEFAULT_AIHOT_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000;

export function resolveDefaultSwitchboardCacheDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const localAppData =
    env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Switchboard', 'cache');
}

export function resolveDefaultAihotCachePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(
    resolveDefaultSwitchboardCacheDir(env),
    'aihot-coding-leaderboard.json',
  );
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, serialized, 'utf8');
  try {
    await fs.rename(tmpPath, filePath);
  } catch {
    await fs.writeFile(filePath, serialized, 'utf8');
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

function stripMarkdownDecorations(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/[*_`~]/gu, '')
    .trim();
}

/**
 * Parses Markdown returned by https://aihot.news/leaderboard/category/coding.md
 * Table format:
 * | 名次 | 模型 | 厂商 | AIHOT 评分 | 上线日期 | 官方 API 价格（每百万 Token，输入 / 输出） |
 */
export function parseAihotCodingMarkdown(
  markdown: string,
  fetchedAt = new Date().toISOString(),
  source = AIHOT_CODING_LEADERBOARD_URL,
): LeaderboardSnapshot {
  const lines = markdown.split(/\r?\n/u);
  let updatedAtSource: string | undefined;
  const entries: LeaderboardEntry[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!updatedAtSource) {
      const updateMatch = /更新[：:]\s*(.+)$/u.exec(line);
      if (updateMatch?.[1]) {
        updatedAtSource = updateMatch[1].trim();
        continue;
      }
    }

    if (!line.startsWith('|')) continue;
    // Skip table separator lines like | --- | --- |
    if (/^[\s|:-]+$/u.test(line)) continue;

    const cells = line
      .replace(/^\|/u, '')
      .replace(/\|$/u, '')
      .split('|')
      .map((c) => stripMarkdownDecorations(c));

    if (cells.length < 4) continue;

    const rankText = cells[0]?.replace(/[^\d]/gu, '') ?? '';
    const rank = Number.parseInt(rankText, 10);
    if (!Number.isInteger(rank) || rank <= 0) continue;

    const model = cells[1]?.trim() ?? '';
    const vendor = cells[2]?.trim() || 'Unknown';
    const scoreText = cells[3]?.replace(/[^\d.-]/gu, '') ?? '';
    const score = Number.parseFloat(scoreText);
    if (!model || !Number.isFinite(score)) continue;

    const releaseDateRaw = cells[4]?.trim();
    const priceTextRaw = cells[5]?.trim();
    const releaseDate =
      releaseDateRaw && releaseDateRaw !== '-' && releaseDateRaw !== '—'
        ? releaseDateRaw
        : undefined;
    const priceText =
      priceTextRaw && priceTextRaw !== '-' && priceTextRaw !== '—'
        ? priceTextRaw
        : undefined;

    entries.push({
      rank,
      model,
      vendor,
      score,
      ...(releaseDate ? { releaseDate } : {}),
      ...(priceText ? { priceText } : {}),
    });
  }

  entries.sort((a, b) => a.rank - b.rank);

  return {
    source,
    category: 'coding',
    ...(updatedAtSource ? { updatedAtSource } : {}),
    fetchedAt,
    stale: false,
    entries,
  };
}

const GENERIC_NON_MODEL_NAMES = new Set([
  'auto',
  'default',
  'efficient',
  'performance',
  'ultimate',
  'lite',
  'balanced',
  'fast',
]);

const KNOWN_MODEL_ID_ALIASES: Record<string, string[]> = {
  kmodel: ['Kimi K3.2 Flash', 'Kimi K2.5'],
  qmodel_latest: ['Qwen4 Max', 'Qwen3.5 Plus', 'Qwen3 Coder'],
  qmodel: ['Qwen4 Max', 'Qwen3 Coder'],
  dmodel: ['DeepSeek V4.1 Flash', 'DeepSeek V4 Pro', 'DeepSeek V4'],
  mmodel_latest: ['MiniMax-M4', 'MiniMax M4'],
  mmodel: ['MiniMax-M4', 'MiniMax M4'],
  jmodel: ['Step 5', 'Step-5'],
  opus: ['Claude Opus 5.6', 'Claude Opus 5.5', 'Claude Opus 4.6', 'Claude Opus 4.5'],
  sonnet: ['Claude Sonnet 5.6', 'Claude Sonnet 5.5', 'Claude Sonnet 4.6', 'Claude Sonnet 4.5'],
  'deepseek-reasoner': ['DeepSeek V4 Pro', 'DeepSeek V4.1 Flash', 'DeepSeek R1'],
  'deepseek-chat': ['DeepSeek V4.1 Flash', 'DeepSeek V4', 'DeepSeek V3'],
  codex: ['GPT-6.3 Astra', 'GPT-5.3 Codex', 'GPT-5.2 Codex', 'GPT-5 Codex'],
};

function stripEffortAndQualifiers(raw: string): string {
  return raw
    .replace(/\((?:low|medium|high|xhigh|max|reasoning|preview|new)\)/giu, ' ')
    .replace(/-(?:low|medium|high|xhigh|max)$/iu, '')
    .replace(/-\d{8}$/u, '')
    .trim();
}

function normalizeSpaced(raw: string): string {
  return stripEffortAndQualifiers(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
}

function normalizeSplitAlphaNum(raw: string): string {
  return normalizeSpaced(raw)
    .replace(/([a-z])(\d)/gu, '$1 $2')
    .replace(/(\d)([a-z])/gu, '$1 $2')
    .replace(/\s+/gu, ' ')
    .trim();
}

function normalizeCompact(raw: string): string {
  return stripEffortAndQualifiers(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '');
}

function extractNumericTokens(tokens: string[]): string[] {
  return tokens.filter((t) => /^\d+$/u.test(t));
}

function sameTokenMultiset(a: string[], b: string[]): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((v, idx) => v === sortedB[idx]);
}

function scoreCandidateAgainstEntry(query: string, entry: LeaderboardEntry): number {
  const qSpaced = normalizeSpaced(query);
  if (!qSpaced || GENERIC_NON_MODEL_NAMES.has(qSpaced)) return -1;

  const qCompact = normalizeCompact(query);
  const qSplit = normalizeSplitAlphaNum(query);
  const qTokens = qSplit.split(' ').filter(Boolean);

  const eSpaced = normalizeSpaced(entry.model);
  const eCompact = normalizeCompact(entry.model);
  const eSplit = normalizeSplitAlphaNum(entry.model);
  const eTokens = eSplit.split(' ').filter(Boolean);

  // Tier 1: Exact normalized match
  if (qSpaced === eSpaced || qCompact === eCompact || qSplit === eSplit) {
    return 1000;
  }

  // Tier 2: Identical token multiset (e.g. "Claude Opus 5.5" <-> "Claude 5.5 Opus")
  if (qTokens.length >= 2 && sameTokenMultiset(qTokens, eTokens)) {
    return 950;
  }

  // Tier 3: Strict prefix match (e.g. "DeepSeek V4.1 Flash" -> "DeepSeek V4.1 Flash 1214")
  if (qTokens.length >= 2 && eSplit.startsWith(`${qSplit} `)) {
    const extraLen = eSplit.length - qSplit.length;
    return 820 - Math.min(extraLen, 80);
  }

  // Tier 4: Reverse prefix match (query has extra qualifier suffix like "thinking" or date)
  if (eTokens.length >= 2 && qSplit.startsWith(`${eSplit} `)) {
    const extraLen = qSplit.length - eSplit.length;
    return 740 - Math.min(extraLen, 80);
  }

  // Tier 5: All query tokens present in entry tokens (with strict numeric token match)
  if (qTokens.length >= 2) {
    const eSet = new Set(eTokens);
    const allQueryInEntry = qTokens.every((t) => eSet.has(t));
    if (allQueryInEntry) {
      const qNums = extractNumericTokens(qTokens);
      const eNums = extractNumericTokens(eTokens);
      // Avoid matching e.g. "Gemini 4" to "Gemini 4.5" when entry has extra version numbers
      // unless extra number looks like a 4-digit release date (e.g. 1214 / 0528).
      const extraNonDateNum = eNums.some((n) => !qNums.includes(n) && n.length < 4);
      if (!extraNonDateNum) {
        const extraTokens = eTokens.length - qTokens.length;
        return 650 - Math.min(extraTokens * 15, 120);
      }
    }
  }

  return -1;
}

/**
 * Matches a local CLI model (id + displayName) to the best entry in AIHOT coding leaderboard.
 */
export function matchModelToLeaderboard(
  modelId: string,
  displayName: string | undefined,
  entries: LeaderboardEntry[],
): LeaderboardEntry | undefined {
  if (!entries || entries.length === 0) return undefined;

  const cleanId = modelId.trim();
  const cleanDisplay = displayName?.trim();
  if (
    cleanDisplay &&
    GENERIC_NON_MODEL_NAMES.has(normalizeSpaced(cleanDisplay)) &&
    GENERIC_NON_MODEL_NAMES.has(normalizeSpaced(cleanId))
  ) {
    return undefined;
  }

  const queries: string[] = [];
  const hasDistinctDisplayName =
    Boolean(cleanDisplay) &&
    !GENERIC_NON_MODEL_NAMES.has(normalizeSpaced(cleanDisplay!)) &&
    normalizeSpaced(cleanDisplay!) !== normalizeSpaced(cleanId);

  if (cleanDisplay && !GENERIC_NON_MODEL_NAMES.has(normalizeSpaced(cleanDisplay))) {
    queries.push(cleanDisplay);
  }
  if (cleanId && !GENERIC_NON_MODEL_NAMES.has(normalizeSpaced(cleanId))) {
    queries.push(cleanId);
  }
  if (!hasDistinctDisplayName) {
    const aliases = KNOWN_MODEL_ID_ALIASES[cleanId.toLowerCase()];
    if (aliases) {
      queries.push(...aliases);
    }
  }

  let bestEntry: LeaderboardEntry | undefined;
  let bestScore = -1;

  for (let qi = 0; qi < queries.length; qi++) {
    const query = queries[qi]!;
    // Slight preference for earlier query (displayName > modelId > alias)
    const queryPriorityBonus = Math.max(0, 10 - qi * 3);
    for (const entry of entries) {
      const rawScore = scoreCandidateAgainstEntry(query, entry);
      if (rawScore < 0) continue;
      const total = rawScore + queryPriorityBonus;
      if (
        total > bestScore ||
        (total === bestScore && bestEntry && entry.rank < bestEntry.rank)
      ) {
        bestScore = total;
        bestEntry = entry;
      }
    }
    if (bestScore >= 1000) {
      break;
    }
  }

  return bestEntry;
}

export interface AihotLeaderboardServiceOptions {
  url?: string;
  cachePath?: string;
  syncIntervalMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface AihotSyncResult {
  synced: boolean;
  snapshot: LeaderboardSnapshot;
  error?: string;
  rateLimitedUntil?: string;
}

export class AihotLeaderboardService {
  readonly url: string;
  readonly cachePath: string;
  readonly syncIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private cached: LeaderboardSnapshot | null = null;
  private retryAfterUntilMs = 0;
  private timer: NodeJS.Timeout | null = null;
  private inflightSync: Promise<AihotSyncResult> | null = null;

  constructor(options: AihotLeaderboardServiceOptions = {}) {
    this.url = options.url ?? AIHOT_CODING_LEADERBOARD_URL;
    this.cachePath = options.cachePath ?? resolveDefaultAihotCachePath();
    this.syncIntervalMs = options.syncIntervalMs ?? DEFAULT_AIHOT_SYNC_INTERVAL_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  private emptySnapshot(): LeaderboardSnapshot {
    return {
      source: this.url,
      category: 'coding',
      fetchedAt: new Date(this.now()).toISOString(),
      stale: true,
      entries: [],
    };
  }

  async loadFromDisk(): Promise<LeaderboardSnapshot | null> {
    try {
      const raw = await fs.readFile(this.cachePath, 'utf8');
      const parsed = LeaderboardSnapshotSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.cached = parsed.data;
        return parsed.data;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async saveToDisk(snapshot: LeaderboardSnapshot): Promise<void> {
    await writeJsonAtomic(this.cachePath, snapshot);
  }

  isCacheExpired(snapshot: LeaderboardSnapshot | null): boolean {
    if (!snapshot || snapshot.entries.length === 0) return true;
    const fetchedMs = Date.parse(snapshot.fetchedAt);
    if (!Number.isFinite(fetchedMs)) return true;
    return this.now() - fetchedMs >= this.syncIntervalMs;
  }

  async getSnapshot(): Promise<LeaderboardSnapshot> {
    if (this.cached) {
      return this.cached;
    }
    const disk = await this.loadFromDisk();
    if (disk) {
      return disk;
    }
    return this.emptySnapshot();
  }

  private parseRetryAfterMs(headerVal: string | null): number {
    if (!headerVal) return 60_000;
    const asSeconds = Number(headerVal.trim());
    if (Number.isFinite(asSeconds) && asSeconds > 0) {
      return Math.ceil(asSeconds * 1000);
    }
    const asDate = Date.parse(headerVal);
    if (Number.isFinite(asDate)) {
      return Math.max(1_000, asDate - this.now());
    }
    return 60_000;
  }

  async sync(): Promise<AihotSyncResult> {
    if (this.inflightSync) {
      return this.inflightSync;
    }
    const run = this.doSync().finally(() => {
      if (this.inflightSync === run) {
        this.inflightSync = null;
      }
    });
    this.inflightSync = run;
    return run;
  }

  private async doSync(): Promise<AihotSyncResult> {
    const existing = this.cached ?? (await this.loadFromDisk());

    if (this.retryAfterUntilMs > this.now()) {
      const fallback = existing ? { ...existing, stale: true } : this.emptySnapshot();
      this.cached = fallback;
      const untilIso = new Date(this.retryAfterUntilMs).toISOString();
      return {
        synced: false,
        snapshot: fallback,
        error: `Rate limited by AIHOT until ${untilIso}`,
        rateLimitedUntil: untilIso,
      };
    }

    try {
      const response = await this.fetchImpl(this.url, {
        method: 'GET',
        headers: {
          'Accept-Encoding': 'gzip, deflate',
          'User-Agent': 'aihot-api/2.0.0',
          Accept: 'text/markdown, text/plain;q=0.9, */*;q=0.8',
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (response.status === 429) {
        const waitMs = this.parseRetryAfterMs(response.headers.get('retry-after'));
        this.retryAfterUntilMs = this.now() + waitMs;
        const untilIso = new Date(this.retryAfterUntilMs).toISOString();
        const fallback = existing ? { ...existing, stale: true } : this.emptySnapshot();
        this.cached = fallback;
        return {
          synced: false,
          snapshot: fallback,
          error: `HTTP 429 from AIHOT; Retry-After respected until ${untilIso}`,
          rateLimitedUntil: untilIso,
        };
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const markdown = await response.text();
      const snapshot = parseAihotCodingMarkdown(
        markdown,
        new Date(this.now()).toISOString(),
        this.url,
      );
      if (snapshot.entries.length === 0) {
        throw new Error('Parsed 0 entries from AIHOT coding leaderboard markdown');
      }

      this.cached = snapshot;
      await this.saveToDisk(snapshot).catch(() => undefined);
      return { synced: true, snapshot };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const fallback = existing ? { ...existing, stale: true } : this.emptySnapshot();
      this.cached = fallback;
      return {
        synced: false,
        snapshot: fallback,
        error: errorMsg,
      };
    }
  }

  startAutoSync(): void {
    if (this.timer) return;
    // Non-blocking boot check: load disk cache and refresh in background if missing/stale (>12h)
    void this.loadFromDisk()
      .then((disk) => {
        if (this.isCacheExpired(disk)) {
          return this.sync();
        }
        return undefined;
      })
      .catch(() => undefined);

    this.timer = setInterval(() => {
      void this.sync().catch(() => undefined);
    }, this.syncIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
