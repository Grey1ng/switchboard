import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ProviderCatalogEntrySchema,
  REASONING_EFFORTS,
  isCustomAcpProviderId,
  type AcpSlashCommand,
  type AgentRuntimeKind,
  type ApiProviderPublicSummary,
  type CliProviderId,
  type CustomAcpProvider,
  type LeaderboardEntry,
  type ProviderCatalogEntry,
  type ProviderHealth,
  type ProviderModelOption,
  type ReasoningEffort,
} from '@switchboard/contracts';
import { AcpClient } from '@switchboard/acp-client';
import { getVendorPreset } from '../runtime/api-agent/vendor-presets.js';
import { unwrapWindowsCmdShim } from '../runtime/cmd-unwrap.js';
import { AcpCliRuntimeAdapter } from '../runtime/runtime-adapter.js';
import {
  AihotLeaderboardService,
  matchModelToLeaderboard,
  resolveDefaultSwitchboardCacheDir,
  writeJsonAtomic,
} from './aihot-leaderboard.js';
import {
  probeCustomAcpProvider,
  probeProvidersHealth,
  type ProviderProbeConfig,
} from './provider-health.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_CATALOG_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export const TRAE_BRIDGE_MODEL_ID = 'trae-desktop-default';

const KNOWN_MODEL_BEARING_ACP_PROVIDERS = new Set<string>([
  'agy',
  'qoderclicn',
  'qodercli',
  'workbuddy',
  'doubao',
]);

export function hasPoisonedEmptyCatalog(entries: ProviderCatalogEntry[]): boolean {
  return entries.some(
    (entry) =>
      KNOWN_MODEL_BEARING_ACP_PROVIDERS.has(entry.providerId) &&
      entry.runtimeKind !== 'client-bridge' &&
      entry.available &&
      entry.models.length === 0,
  );
}

const HEADLESS_CURATED_MODELS: Record<
  'claude' | 'codex',
  {
    defaultModel: string;
    supportedEfforts: ReasoningEffort[];
    defaultEffort: ReasoningEffort;
    models: Array<{ id: string; name: string; description: string }>;
  }
> = {
  claude: {
    defaultModel: 'claude-sonnet-4-6',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    models: [
      {
        id: 'claude-opus-4-6',
        name: 'Claude Opus 4.6',
        description: 'Anthropic 旗舰编程与复杂架构推理模型',
      },
      {
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        description: 'Anthropic 均衡高效主力编程模型',
      },
      {
        id: 'claude-opus-4-5',
        name: 'Claude Opus 4.5',
        description: 'Anthropic 深度代码分析模型',
      },
      {
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        description: 'Anthropic 稳定工程实现模型',
      },
      {
        id: 'claude-haiku-4-5',
        name: 'Claude Haiku 4.5',
        description: 'Anthropic 轻量快速响应模型',
      },
    ],
  },
  codex: {
    defaultModel: 'gpt-5.3-codex',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    models: [
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        description: 'OpenAI 旗舰通用与复杂工程推理模型',
      },
      {
        id: 'gpt-5.3-codex',
        name: 'GPT-5.3 Codex',
        description: 'OpenAI 专用代码生成与终端协作模型',
      },
      {
        id: 'gpt-5.2-codex',
        name: 'GPT-5.2 Codex',
        description: 'OpenAI 高性价比编程执行模型',
      },
      {
        id: 'o3',
        name: 'OpenAI o3',
        description: 'OpenAI 深度逻辑与疑难排障推理模型',
      },
    ],
  },
};

function buildCuratedHeadlessCatalog(providerId: 'claude' | 'codex'): {
  defaultModel: string;
  supportedEfforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort;
  models: ProviderModelOption[];
} {
  const preset = HEADLESS_CURATED_MODELS[providerId];
  return {
    defaultModel: preset.defaultModel,
    supportedEfforts: [...preset.supportedEfforts],
    defaultEffort: preset.defaultEffort,
    models: preset.models.map((m) => ({
      id: m.id,
      name: m.name,
      description: m.description,
      locked: false,
      recommendedDefaultAllowed: isRecommendedDefaultAllowed(m.id, m.name, false, providerId),
    })),
  };
}

export function resolveDefaultProviderCatalogCachePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(resolveDefaultSwitchboardCacheDir(env), 'provider-catalog.json');
}

export function parseCreditMultiplier(
  text?: string,
): { creditMultiplier?: number; creditLabel?: string } {
  if (!text) return {};
  const prefixMatch = /(\d+(?:\.\d+)?)\s*x\s*credits?/iu.exec(text);
  if (prefixMatch?.[1]) {
    const value = Number.parseFloat(prefixMatch[1]);
    if (!Number.isFinite(value)) return {};
    return { creditMultiplier: value, creditLabel: `${prefixMatch[1]}x Credit` };
  }
  const suffixMatch = /x\s*(\d+(?:\.\d+)?)\s*credits?/iu.exec(text);
  if (!suffixMatch?.[1]) return {};
  const value = Number.parseFloat(suffixMatch[1]);
  if (!Number.isFinite(value)) return {};
  return {
    creditMultiplier: value,
    creditLabel: `${suffixMatch[1]}x Credit`,
  };
}

export function isModelLocked(
  id: string,
  name: string,
  description?: string,
  raw?: Record<string, unknown>,
): boolean {
  if (raw?.locked === true || raw?.disabled === true || raw?.available === false) {
    return true;
  }
  const combined = `${id} ${name} ${description ?? ''}`;
  return /🔒|\blocked\b|\bunavailable\b|\bupgrade required\b/iu.test(combined);
}

/**
 * Defaults to excluding locked models, and only excludes `claude-*` under Antigravity (`agy`)
 * so scarce Antigravity Claude pools are protected without penalizing Claude Code or Anthropic API.
 */
export function isRecommendedDefaultAllowed(
  id: string,
  name: string,
  locked: boolean,
  providerId?: CliProviderId,
): boolean {
  if (locked) return false;
  if (providerId === 'agy') {
    if (/^claude(?:[-_.]|\b)/iu.test(id.trim())) return false;
    if (/\bclaude\b/iu.test(name)) return false;
  }
  return true;
}

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (
    typeof value === 'string' &&
    (REASONING_EFFORTS as readonly string[]).includes(value)
  );
}

function normalizeEffortValue(value: unknown): ReasoningEffort | undefined {
  if (isReasoningEffort(value)) return value;
  if (typeof value === 'string' && value.toLowerCase() === 'max') return 'xhigh';
  return undefined;
}

function extractEffortsList(raw: unknown): ReasoningEffort[] {
  if (!Array.isArray(raw)) return [];
  const out: ReasoningEffort[] = [];
  for (const item of raw) {
    const candidate =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? ((item as Record<string, unknown>).value ??
            (item as Record<string, unknown>).id ??
            (item as Record<string, unknown>).effort)
          : undefined;
    const effort = normalizeEffortValue(candidate);
    if (effort && !out.includes(effort)) out.push(effort);
  }
  return sortEfforts(out);
}

function sortEfforts(efforts: ReasoningEffort[]): ReasoningEffort[] {
  return [...new Set(efforts)].sort(
    (a, b) => REASONING_EFFORTS.indexOf(a) - REASONING_EFFORTS.indexOf(b),
  );
}

function extractCreditForItem(
  raw: Record<string, unknown>,
  name: string,
  description?: string,
): { creditMultiplier?: number; creditLabel?: string } {
  const meta = raw._meta as Record<string, unknown> | undefined;
  const credits = meta?.credits ?? raw.credits ?? raw.credit_multiplier ?? raw.creditMultiplier;
  if (typeof credits === 'number' && Number.isFinite(credits) && credits >= 0) {
    return { creditMultiplier: credits, creditLabel: `${credits}x Credit` };
  }
  if (typeof credits === 'string') {
    const parsed = parseCreditMultiplier(credits);
    if (parsed.creditMultiplier !== undefined) return parsed;
    const num = Number.parseFloat(credits);
    if (Number.isFinite(num) && num >= 0) {
      return { creditMultiplier: num, creditLabel: `${credits}x Credit` };
    }
  }
  return parseCreditMultiplier(description ?? name);
}

interface RawOptionEntry {
  value: string;
  name?: string;
  description?: string;
  [key: string]: unknown;
}

function flattenConfigOptionChoices(rawOptions: unknown): RawOptionEntry[] {
  if (!Array.isArray(rawOptions)) return [];
  const flat: RawOptionEntry[] = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (Array.isArray(obj.options)) {
      flat.push(...flattenConfigOptionChoices(obj.options));
    } else if (typeof obj.value === 'string' && obj.value.trim()) {
      flat.push(obj as RawOptionEntry);
    } else if (typeof obj.id === 'string' && obj.id.trim()) {
      flat.push({ ...obj, value: obj.id } as RawOptionEntry);
    }
  }
  return flat;
}

export function parseAcpConfigOptions(
  providerId: CliProviderId,
  configOptions: unknown[] | undefined,
  legacyModels?: Record<string, unknown>,
): {
  models: ProviderModelOption[];
  defaultModel?: string;
  supportedEfforts: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
} {
  const models: ProviderModelOption[] = [];
  const seenModelIds = new Set<string>();
  const metaEffortsPool: ReasoningEffort[] = [];
  let defaultModel: string | undefined;
  let supportedEfforts: ReasoningEffort[] = [];
  let defaultEffort: ReasoningEffort | undefined;

  const collectModelEntry = (raw: Record<string, unknown>, idRaw: string, nameRaw: unknown) => {
    const id = idRaw.trim();
    if (!id || seenModelIds.has(id)) return;
    seenModelIds.add(id);
    const name =
      typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim() : id;
    const description =
      typeof raw.description === 'string' && raw.description.trim()
        ? raw.description.trim()
        : undefined;
    const credit = extractCreditForItem(raw, name, description);
    const locked = isModelLocked(id, name, description, raw);
    const meta = raw._meta as Record<string, unknown> | undefined;
    const itemEfforts = extractEffortsList(meta?.effortOptions ?? raw.efforts);
    for (const e of itemEfforts) {
      if (!metaEffortsPool.includes(e)) metaEffortsPool.push(e);
    }
    models.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(credit.creditMultiplier !== undefined
        ? { creditMultiplier: credit.creditMultiplier }
        : {}),
      ...(credit.creditLabel ? { creditLabel: credit.creditLabel } : {}),
      locked,
      recommendedDefaultAllowed: isRecommendedDefaultAllowed(id, name, locked, providerId),
    });
  };

  if (Array.isArray(configOptions)) {
    for (const rawOpt of configOptions) {
      if (!rawOpt || typeof rawOpt !== 'object') continue;
      const opt = rawOpt as Record<string, unknown>;
      const optId = typeof opt.id === 'string' ? opt.id.toLowerCase() : '';
      const category = typeof opt.category === 'string' ? opt.category.toLowerCase() : '';

      if (optId === 'model' || category === 'model') {
        if (typeof opt.currentValue === 'string' && opt.currentValue.trim()) {
          defaultModel = opt.currentValue.trim();
        }
        const meta = opt._meta as Record<string, unknown> | undefined;
        for (const e of extractEffortsList(meta?.effortOptions)) {
          if (!metaEffortsPool.includes(e)) metaEffortsPool.push(e);
        }
        const choices = flattenConfigOptionChoices(opt.options);
        for (const choice of choices) {
          collectModelEntry(choice, choice.value, choice.name);
        }
      } else if (
        optId === 'thought_level' ||
        optId === 'reasoning_effort' ||
        optId === 'effort' ||
        category === 'thought_level'
      ) {
        if (isReasoningEffort(opt.currentValue)) {
          defaultEffort = opt.currentValue;
        }
        const choices = flattenConfigOptionChoices(opt.options);
        const efforts: ReasoningEffort[] = [];
        for (const choice of choices) {
          const normalized = normalizeEffortValue(choice.value);
          if (normalized && !efforts.includes(normalized)) {
            efforts.push(normalized);
          }
        }
        const meta = opt._meta as Record<string, unknown> | undefined;
        for (const e of extractEffortsList(meta?.effortOptions)) {
          if (!efforts.includes(e)) efforts.push(e);
        }
        if (efforts.length > 0) {
          supportedEfforts = sortEfforts(efforts);
        }
      }
    }
  }

  // Secondary fallback: legacy `models.availableModels` field returned by WorkBuddy and other ACPs
  if (models.length === 0 && legacyModels && typeof legacyModels === 'object') {
    const avail = (legacyModels as { availableModels?: unknown }).availableModels;
    const current = (legacyModels as { currentModelId?: unknown }).currentModelId;
    if (typeof current === 'string' && current.trim()) {
      defaultModel = current.trim();
    }
    const legacyMeta = (legacyModels as { _meta?: unknown })._meta as
      | Record<string, unknown>
      | undefined;
    for (const e of extractEffortsList(legacyMeta?.effortOptions)) {
      if (!metaEffortsPool.includes(e)) metaEffortsPool.push(e);
    }
    if (Array.isArray(avail)) {
      for (const item of avail) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const id =
          typeof obj.modelId === 'string'
            ? obj.modelId
            : typeof obj.id === 'string'
              ? obj.id
              : '';
        collectModelEntry(obj, id, obj.name);
      }
    }
  }

  if (supportedEfforts.length === 0 && metaEffortsPool.length > 0) {
    supportedEfforts = sortEfforts(metaEffortsPool);
  }

  // Default effort levels per CLI protocol spec
  if (supportedEfforts.length === 0) {
    if (
      providerId === 'qoderclicn' ||
      providerId === 'qodercli' ||
      providerId === 'workbuddy' ||
      providerId === 'doubao' ||
      providerId === 'opencode' ||
      providerId === 'gemini' ||
      providerId === 'dsh' ||
      isCustomAcpProviderId(providerId)
    ) {
      supportedEfforts = ['low', 'medium', 'high'];
      defaultEffort = defaultEffort ?? 'medium';
    } else if (providerId === 'agy' || providerId === 'claude' || providerId === 'codex') {
      supportedEfforts = ['low', 'medium', 'high', 'xhigh'];
      defaultEffort = defaultEffort ?? 'high';
    }
  }

  if (!defaultEffort || !supportedEfforts.includes(defaultEffort)) {
    defaultEffort = supportedEfforts.includes('high')
      ? 'high'
      : supportedEfforts[0];
  }

  return {
    models,
    ...(defaultModel ? { defaultModel } : {}),
    supportedEfforts,
    ...(defaultEffort ? { defaultEffort } : {}),
  };
}

/**
 * Fallback parser for `agy models` / `qoderclicn --list-models` stdout.
 */
export function parseCliModelsFallbackOutput(
  providerId: CliProviderId,
  stdout: string,
): ProviderModelOption[] {
  const models: ProviderModelOption[] = [];
  const seen = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || /^[-=─]+$/u.test(line)) continue;
    // Skip table headers
    if (/^(model|id|name)\b/iu.test(line) && /description|credit|status/iu.test(line)) {
      continue;
    }

    let id = '';
    let name = '';
    let description: string | undefined;

    if (line.includes('|')) {
      const cols = line
        .replace(/^\|/u, '')
        .replace(/\|$/u, '')
        .split('|')
        .map((c) => c.trim())
        .filter(Boolean);
      if (cols.length >= 1) {
        id = cols[0]!.replace(/^[*•-]\s*/u, '').trim();
        name = cols[1] ?? id;
        description = cols.slice(2).join(' · ') || undefined;
      }
    } else {
      const bulletStripped = line.replace(/^[*•-]\s+/u, '').trim();
      const parenMatch = /^([a-zA-Z0-9._:/-]+)\s+\(([^)]+)\)\s*(?:[-–—:]\s*(.+))?$/u.exec(
        bulletStripped,
      );
      if (parenMatch) {
        id = parenMatch[1]!;
        name = parenMatch[2]!.trim();
        description = parenMatch[3]?.trim();
      } else {
        const dashMatch = /^([a-zA-Z0-9._:/-]+)\s+(?:[-–—:]|\s{2,})\s*(.+)$/u.exec(
          bulletStripped,
        );
        if (dashMatch) {
          id = dashMatch[1]!;
          const rest = dashMatch[2]!.trim();
          name = rest.split(/\s+[·|—-]\s+/u)[0]?.trim() || id;
          description = rest;
        } else if (/^[a-zA-Z0-9._:/-]+$/u.test(bulletStripped)) {
          id = bulletStripped;
          name = bulletStripped;
        }
      }
    }

    if (!id || seen.has(id)) continue;
    // Ignore obvious non-model log prefixes
    if (/^(available|models|usage|warning|error|info|total|note)[:：]?$/iu.test(id)) {
      continue;
    }
    seen.add(id);

    const credit = parseCreditMultiplier(description ?? name);
    const locked = isModelLocked(id, name, description);
    models.push({
      id,
      name: name || id,
      ...(description ? { description } : {}),
      ...(credit.creditMultiplier !== undefined
        ? { creditMultiplier: credit.creditMultiplier }
        : {}),
      ...(credit.creditLabel ? { creditLabel: credit.creditLabel } : {}),
      locked,
      recommendedDefaultAllowed: isRecommendedDefaultAllowed(id, name, locked, providerId),
    });
  }

  return models;
}

export function enrichCatalogWithLeaderboard(
  entries: ProviderCatalogEntry[],
  leaderboardEntries: LeaderboardEntry[],
): ProviderCatalogEntry[] {
  if (!leaderboardEntries || leaderboardEntries.length === 0) {
    return entries;
  }
  return entries.map((entry) => ({
    ...entry,
    models: entry.models.map((model) => {
      const matched = matchModelToLeaderboard(model.id, model.name, leaderboardEntries);
      if (!matched) return model;
      return {
        ...model,
        aihotScore: matched.score,
        aihotRank: matched.rank,
        aihotMatchedModel: matched.model,
        aihotVendor: matched.vendor,
      };
    }),
  }));
}

export interface AcpCatalogProbeResult {
  models: ProviderModelOption[];
  defaultModel?: string;
  supportedEfforts: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  commands?: AcpSlashCommand[];
}

export interface DoubaoModelListParseResult {
  models: ProviderModelOption[];
  supportedEfforts: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
}

async function probeSingleProviderViaAcp(
  providerId: CliProviderId,
  executablePath: string,
  timeoutMs = 25_000,
  customProvider?: CustomAcpProvider,
): Promise<AcpCatalogProbeResult> {
  const cwd = os.tmpdir();
  const args = AcpCliRuntimeAdapter.resolveAcpArgs(providerId, undefined, customProvider);
  const unwrapped = unwrapWindowsCmdShim(executablePath, args);
  const client = new AcpClient({
    command: unwrapped.command,
    args: unwrapped.args,
    cwd,
    requestTimeoutMs: timeoutMs,
    clientInfo: { name: 'switchboard-catalog-probe', version: '0.1.0' },
  });

  let commands: AcpSlashCommand[] | undefined;
  let commandsTimer: NodeJS.Timeout | undefined;
  let resolveCommands!: () => void;
  const commandsReady = new Promise<void>((resolve) => {
    resolveCommands = resolve;
  });
  const unsubscribe = client.onUpdate((update) => {
    if (update.kind === 'commands_updated' && commands === undefined) {
      commands = update.commands;
      resolveCommands();
    }
  });

  try {
    await client.start();
    await client.initialize();
    const session = await client.newSession({ cwd, mcpServers: [] });
    if (commands === undefined) {
      await Promise.race([
        commandsReady,
        new Promise<void>((resolve) => {
          commandsTimer = setTimeout(resolve, 600);
        }),
      ]);
    }
    return {
      ...parseAcpConfigOptions(providerId, session.configOptions, session.models),
      ...(commands !== undefined ? { commands } : {}),
    };
  } finally {
    if (commandsTimer) clearTimeout(commandsTimer);
    unsubscribe();
    await client.dispose().catch(() => undefined);
  }
}

/**
 * Parses `doubao model list --json` output, stripping non-JSON log prefixes
 * such as `[cli-chat] {"level":"info",...}` lines before reading `result.models`.
 */
export function parseDoubaoModelListOutput(stdout: string): DoubaoModelListParseResult {
  const lines = stdout.split(/\r?\n/u);
  const candidates: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.trimStart().startsWith('{')) {
      candidates.push(lines.slice(i).join('\n'));
    }
  }
  candidates.push(stdout);

  let root: Record<string, unknown> | undefined;
  for (const text of candidates) {
    const endIdx = text.lastIndexOf('}');
    if (endIdx < 0) continue;
    try {
      const parsed = JSON.parse(text.slice(0, endIdx + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const res = obj.result as Record<string, unknown> | undefined;
        if (
          (res && typeof res === 'object' && Array.isArray(res.models)) ||
          Array.isArray(obj.models)
        ) {
          root = obj;
          break;
        }
      }
    } catch {
      // try next candidate start
    }
  }

  if (!root) {
    return { models: [], supportedEfforts: [] };
  }

  const resultObj = root.result as Record<string, unknown> | undefined;
  const rawModels = Array.isArray(resultObj?.models)
    ? (resultObj!.models as unknown[])
    : Array.isArray(root.models)
      ? (root.models as unknown[])
      : [];

  const models: ProviderModelOption[] = [];
  const seen = new Set<string>();
  const allEfforts: ReasoningEffort[] = [];
  const defaultsFromItems: ReasoningEffort[] = [];

  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const idRaw = obj.id ?? obj.model_id ?? obj.modelId ?? obj.model;
    if (typeof idRaw !== 'string' || !idRaw.trim() || seen.has(idRaw.trim())) continue;
    const id = idRaw.trim();
    seen.add(id);
    const name =
      typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : typeof obj.display_name === 'string' && obj.display_name.trim()
          ? obj.display_name.trim()
          : id;
    const description =
      typeof obj.description === 'string' && obj.description.trim()
        ? obj.description.trim()
        : undefined;
    const credit = extractCreditForItem(obj, name, description);
    const locked = isModelLocked(id, name, description, obj);
    models.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(credit.creditMultiplier !== undefined
        ? { creditMultiplier: credit.creditMultiplier }
        : {}),
      ...(credit.creditLabel ? { creditLabel: credit.creditLabel } : {}),
      locked,
      recommendedDefaultAllowed: isRecommendedDefaultAllowed(id, name, locked, 'doubao'),
    });

    for (const e of extractEffortsList(obj.efforts)) {
      if (!allEfforts.includes(e)) allEfforts.push(e);
    }
    const def = normalizeEffortValue(obj.default_effort ?? obj.defaultEffort);
    if (def) defaultsFromItems.push(def);
  }

  const supportedEfforts = sortEfforts(allEfforts);
  const defaultEffort =
    defaultsFromItems.find((d) => supportedEfforts.includes(d)) ??
    (supportedEfforts.includes('medium')
      ? 'medium'
      : supportedEfforts.includes('high')
        ? 'high'
        : supportedEfforts[0]);

  return {
    models,
    supportedEfforts,
    ...(defaultEffort ? { defaultEffort } : {}),
  };
}

async function probeDoubaoModelListViaCli(
  executablePath: string,
): Promise<DoubaoModelListParseResult> {
  const unwrapped = unwrapWindowsCmdShim(executablePath, ['model', 'list', '--json']);
  try {
    const { stdout } = await execFileAsync(unwrapped.command, unwrapped.args, {
      windowsHide: true,
      timeout: 20_000,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8',
    });
    return parseDoubaoModelListOutput(stdout);
  } catch (err) {
    const partial = (err as { stdout?: string } | null)?.stdout;
    if (partial) {
      const parsed = parseDoubaoModelListOutput(partial);
      if (parsed.models.length > 0) return parsed;
    }
    throw err;
  }
}

async function probeSingleProviderViaCliFallback(
  providerId: CliProviderId,
  executablePath: string,
): Promise<ProviderModelOption[]> {
  if (providerId === 'doubao') {
    const res = await probeDoubaoModelListViaCli(executablePath);
    return res.models;
  }
  const args = providerId === 'agy' ? ['models'] : ['--list-models'];
  const unwrapped = unwrapWindowsCmdShim(executablePath, args);
  const { stdout } = await execFileAsync(unwrapped.command, unwrapped.args, {
    windowsHide: true,
    timeout: 12_000,
    encoding: 'utf8',
  });
  return parseCliModelsFallbackOutput(providerId, stdout);
}

export interface ProviderCatalogServiceOptions {
  providerConfig?: ProviderProbeConfig;
  getCustomAcpProviders?: () => CustomAcpProvider[];
  getApiProviders?: () => Promise<ApiProviderPublicSummary[]> | ApiProviderPublicSummary[];
  providerProber?: () => Promise<ProviderHealth[]>;
  acpCatalogProber?: (
    providerId: CliProviderId,
    executablePath: string,
    customProvider?: CustomAcpProvider,
  ) => Promise<AcpCatalogProbeResult>;
  cliFallbackProber?: (
    providerId: CliProviderId,
    executablePath: string,
  ) => Promise<ProviderModelOption[]>;
  doubaoModelListProber?: () => Promise<DoubaoModelListParseResult>;
  leaderboardService?: AihotLeaderboardService;
  cachePath?: string;
  cacheTtlMs?: number;
}

interface ProviderCatalogDiskCache {
  savedAt: string;
  providers: ProviderCatalogEntry[];
}

export class ProviderCatalogService {
  private readonly options: ProviderCatalogServiceOptions;
  private readonly cachePath: string;
  private readonly cacheTtlMs: number;
  private cachedRaw: ProviderCatalogEntry[] | null = null;
  private cachedAtMs = 0;
  private cacheGeneration = 0;
  private inflightProbe: Promise<ProviderCatalogEntry[]> | null = null;

  constructor(options: ProviderCatalogServiceOptions = {}) {
    this.options = options;
    this.cachePath = options.cachePath ?? resolveDefaultProviderCatalogCachePath();
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  }

  invalidateCache(): void {
    this.cacheGeneration += 1;
    this.cachedRaw = null;
    this.cachedAtMs = 0;
    this.inflightProbe = null;
    void fs.rm(this.cachePath, { force: true }).catch(() => undefined);
  }

  private async loadDiskCache(): Promise<ProviderCatalogEntry[] | null> {
    try {
      const raw = await fs.readFile(this.cachePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ProviderCatalogDiskCache>;
      if (!parsed || !Array.isArray(parsed.providers) || !parsed.savedAt) return null;
      const savedMs = Date.parse(parsed.savedAt);
      if (!Number.isFinite(savedMs)) return null;
      if (Date.now() - savedMs >= this.cacheTtlMs) return null;
      const entries = parsed.providers.map((p) => ProviderCatalogEntrySchema.parse(p));
      if (hasPoisonedEmptyCatalog(entries)) {
        return null;
      }
      this.cachedRaw = entries;
      this.cachedAtMs = savedMs;
      return entries;
    } catch {
      return null;
    }
  }

  private async saveDiskCache(providers: ProviderCatalogEntry[]): Promise<void> {
    const payload: ProviderCatalogDiskCache = {
      savedAt: new Date().toISOString(),
      providers,
    };
    await writeJsonAtomic(this.cachePath, payload);
  }

  private async probeSingleEntry(
    health: ProviderHealth,
    customProvider?: CustomAcpProvider,
  ): Promise<ProviderCatalogEntry> {
    const probedAt = new Date().toISOString();
    const displayName = health.displayName ?? customProvider?.name;
    const runtimeKind: AgentRuntimeKind =
      health.runtimeKind ?? (health.providerId === 'trae' ? 'client-bridge' : 'acp-cli');
    const supportsCoordinator =
      health.supportsCoordinator ??
      (runtimeKind !== 'client-bridge' && runtimeKind !== 'headless-cli');
    const engineFields = {
      ...(displayName ? { displayName } : {}),
      runtimeKind,
      supportsCoordinator,
    };
    const defaultEfforts: ReasoningEffort[] =
      health.providerId === 'agy' || health.providerId === 'claude' || health.providerId === 'codex'
        ? ['low', 'medium', 'high', 'xhigh']
        : ['low', 'medium', 'high'];
    const defaultEffort: ReasoningEffort =
      health.providerId === 'agy' || health.providerId === 'claude' || health.providerId === 'codex'
        ? 'high'
        : 'medium';

    if (!health.available) {
      return {
        providerId: health.providerId,
        available: false,
        ...(health.executablePath ? { executablePath: health.executablePath } : {}),
        ...(health.version ? { version: health.version } : {}),
        acpSupported: health.acpSupported,
        probeSource: 'unavailable',
        ...engineFields,
        models: [],
        supportedEfforts: defaultEfforts,
        defaultEffort,
        ...(health.error ? { error: health.error } : {}),
        probedAt,
      };
    }

    if (health.providerId === 'trae' || runtimeKind === 'client-bridge') {
      return {
        providerId: health.providerId,
        ...(displayName ? { displayName } : {}),
        available: true,
        ...(health.executablePath ? { executablePath: health.executablePath } : {}),
        version: health.version ?? 'desktop-bridge',
        acpSupported: false,
        probeSource: 'bridge',
        runtimeKind: 'client-bridge',
        supportsCoordinator: false,
        defaultModel: TRAE_BRIDGE_MODEL_ID,
        models: [
          {
            id: TRAE_BRIDGE_MODEL_ID,
            name: 'TRAE 桌面端当前模型',
            description: '由 TRAE 桌面端界面选择模型，经合规 MCP/HTTP 桥接执行',
            locked: false,
            recommendedDefaultAllowed: true,
          },
        ],
        supportedEfforts: defaultEfforts,
        defaultEffort,
        probedAt,
      };
    }

    if (runtimeKind === 'headless-cli' && (health.providerId === 'claude' || health.providerId === 'codex')) {
      const curated = buildCuratedHeadlessCatalog(health.providerId);
      return {
        providerId: health.providerId,
        ...(displayName ? { displayName } : {}),
        available: true,
        ...(health.executablePath ? { executablePath: health.executablePath } : {}),
        ...(health.version ? { version: health.version } : {}),
        acpSupported: false,
        probeSource: 'cli_fallback',
        runtimeKind: 'headless-cli',
        supportsCoordinator: false,
        defaultModel: curated.defaultModel,
        models: curated.models,
        supportedEfforts: curated.supportedEfforts,
        defaultEffort: curated.defaultEffort,
        probedAt,
      };
    }

    if (!health.executablePath) {
      return {
        providerId: health.providerId,
        available: true,
        ...(health.version ? { version: health.version } : {}),
        acpSupported: health.acpSupported,
        probeSource: 'unavailable',
        ...engineFields,
        models: [],
        supportedEfforts: defaultEfforts,
        defaultEffort,
        probedAt,
      };
    }

    const executablePath = health.executablePath;
    const acpProber =
      this.options.acpCatalogProber ??
      ((pid: CliProviderId, exe: string, custom?: CustomAcpProvider) =>
        probeSingleProviderViaAcp(pid, exe, 25_000, custom));

    if (health.providerId === 'doubao') {
      const modelListProber =
        this.options.doubaoModelListProber ??
        (() => probeDoubaoModelListViaCli(executablePath));
      const shouldRunModelList =
        !this.options.acpCatalogProber || Boolean(this.options.doubaoModelListProber);

      let acpError: string | undefined;
      let acpResult: AcpCatalogProbeResult | undefined;
      try {
        acpResult = await acpProber('doubao', executablePath);
      } catch (err) {
        acpError = err instanceof Error ? err.message : String(err);
      }

      if (acpResult && acpResult.models.length > 0) {
        let models = acpResult.models;
        let supportedEfforts = acpResult.supportedEfforts.length
          ? acpResult.supportedEfforts
          : defaultEfforts;
        let resolvedDefaultEffort = acpResult.defaultEffort ?? defaultEffort;

        if (shouldRunModelList) {
          try {
            const ml = await modelListProber();
            if (ml.models.length > 0) {
              const mlById = new Map(ml.models.map((m) => [m.id, m]));
              models = acpResult.models.map((m) => {
                const extra = mlById.get(m.id);
                if (!extra) return m;
                return {
                  ...m,
                  ...(m.creditMultiplier === undefined && extra.creditMultiplier !== undefined
                    ? { creditMultiplier: extra.creditMultiplier, creditLabel: extra.creditLabel }
                    : {}),
                };
              });
              for (const extra of ml.models) {
                if (!models.some((m) => m.id === extra.id)) models.push(extra);
              }
              if (ml.supportedEfforts.length > 0) {
                supportedEfforts = ml.supportedEfforts;
                if (ml.defaultEffort && ml.supportedEfforts.includes(ml.defaultEffort)) {
                  resolvedDefaultEffort = ml.defaultEffort;
                }
              }
            }
          } catch {
            // Best-effort enrichment only: keep working ACP models
          }
        }

        return {
          providerId: 'doubao',
          available: true,
          executablePath,
          ...(health.version ? { version: health.version } : {}),
          acpSupported: true,
          probeSource: 'acp',
          ...engineFields,
          ...(acpResult.defaultModel
            ? { defaultModel: acpResult.defaultModel }
            : models[0]
              ? { defaultModel: models[0].id }
              : {}),
          models,
          supportedEfforts,
          ...(resolvedDefaultEffort ? { defaultEffort: resolvedDefaultEffort } : {}),
          ...(acpResult.commands !== undefined ? { commands: acpResult.commands } : {}),
          probedAt,
        };
      }

      // ACP failed or empty: fallback to `doubao model list --json`
      if (!this.options.acpCatalogProber || this.options.doubaoModelListProber) {
        try {
          const ml = await modelListProber();
          if (ml.models.length > 0) {
            return {
              providerId: 'doubao',
              available: true,
              executablePath,
              ...(health.version ? { version: health.version } : {}),
              acpSupported: health.acpSupported,
              probeSource: 'cli_fallback',
              ...engineFields,
              defaultModel: ml.models[0]!.id,
              models: ml.models,
              supportedEfforts: ml.supportedEfforts.length ? ml.supportedEfforts : defaultEfforts,
              defaultEffort: ml.defaultEffort ?? defaultEffort,
              ...(acpError ? { error: `ACP probe fallback (${acpError})` } : {}),
              probedAt,
            };
          }
        } catch (mlErr) {
          acpError = `${acpError ?? 'ACP 返回空模型目录'}; model list fallback: ${mlErr instanceof Error ? mlErr.message : String(mlErr)}`;
        }
      }
      if (acpError && (!this.options.acpCatalogProber || this.options.doubaoModelListProber)) {
        return {
          providerId: 'doubao',
          available: true,
          executablePath,
          ...(health.version ? { version: health.version } : {}),
          acpSupported: health.acpSupported,
          probeSource: 'unavailable',
          ...engineFields,
          models: [],
          supportedEfforts: defaultEfforts,
          defaultEffort,
          error: acpError,
          probedAt,
        };
      }
    }

    try {
      const acpRes = await acpProber(health.providerId, executablePath, customProvider);
      if (acpRes.models.length > 0) {
        return {
          providerId: health.providerId,
          available: true,
          executablePath,
          ...(health.version ? { version: health.version } : {}),
          acpSupported: true,
          probeSource: 'acp',
          ...engineFields,
          ...(acpRes.defaultModel ? { defaultModel: acpRes.defaultModel } : {}),
          models: acpRes.models,
          supportedEfforts: acpRes.supportedEfforts,
          ...(acpRes.defaultEffort ? { defaultEffort: acpRes.defaultEffort } : {}),
          ...(acpRes.commands !== undefined ? { commands: acpRes.commands } : {}),
          probedAt,
        };
      }
    } catch (acpErr) {
      if (health.providerId === 'claude' || health.providerId === 'codex') {
        const curated = buildCuratedHeadlessCatalog(health.providerId);
        return {
          providerId: health.providerId,
          available: true,
          executablePath,
          ...(health.version ? { version: health.version } : {}),
          acpSupported: health.acpSupported,
          probeSource: 'cli_fallback',
          ...engineFields,
          defaultModel: curated.defaultModel,
          models: curated.models,
          supportedEfforts: curated.supportedEfforts,
          defaultEffort: curated.defaultEffort,
          error: `ACP probe fallback (${acpErr instanceof Error ? acpErr.message : String(acpErr)})`,
          probedAt,
        };
      }
      if (isCustomAcpProviderId(health.providerId)) {
        return {
          providerId: health.providerId,
          available: true,
          executablePath,
          ...(health.version ? { version: health.version } : {}),
          acpSupported: health.acpSupported,
          probeSource: 'acp',
          ...engineFields,
          models: [],
          supportedEfforts: defaultEfforts,
          defaultEffort,
          error: `ACP probe failed: ${acpErr instanceof Error ? acpErr.message : String(acpErr)}`,
          probedAt,
        };
      }
      // Fall through to CLI list fallback
      const fallbackProber =
        this.options.cliFallbackProber ?? probeSingleProviderViaCliFallback;
      try {
        const models = await fallbackProber(health.providerId, executablePath);
        return {
          providerId: health.providerId,
          available: true,
          executablePath,
          ...(health.version ? { version: health.version } : {}),
          acpSupported: health.acpSupported,
          probeSource: 'cli_fallback',
          ...engineFields,
          ...(models[0] ? { defaultModel: models[0].id } : {}),
          models,
          supportedEfforts: defaultEfforts,
          defaultEffort,
          error: `ACP probe fallback (${acpErr instanceof Error ? acpErr.message : String(acpErr)})`,
          probedAt,
        };
      } catch (cliErr) {
        return {
          providerId: health.providerId,
          available: true,
          executablePath,
          ...(health.version ? { version: health.version } : {}),
          acpSupported: health.acpSupported,
          probeSource: 'unavailable',
          ...engineFields,
          models: [],
          supportedEfforts: defaultEfforts,
          defaultEffort,
          error: `ACP & CLI model probe failed: ${acpErr instanceof Error ? acpErr.message : String(acpErr)}; ${cliErr instanceof Error ? cliErr.message : String(cliErr)}`,
          probedAt,
        };
      }
    }

    // ACP returned 0 models -> curated fallback for claude/codex, direct empty for custom-acp, CLI fallback otherwise
    if (health.providerId === 'claude' || health.providerId === 'codex') {
      const curated = buildCuratedHeadlessCatalog(health.providerId);
      return {
        providerId: health.providerId,
        available: true,
        executablePath,
        ...(health.version ? { version: health.version } : {}),
        acpSupported: health.acpSupported,
        probeSource: 'cli_fallback',
        ...engineFields,
        defaultModel: curated.defaultModel,
        models: curated.models,
        supportedEfforts: curated.supportedEfforts,
        defaultEffort: curated.defaultEffort,
        probedAt,
      };
    }

    if (isCustomAcpProviderId(health.providerId)) {
      return {
        providerId: health.providerId,
        available: true,
        executablePath,
        ...(health.version ? { version: health.version } : {}),
        acpSupported: health.acpSupported,
        probeSource: 'acp',
        ...engineFields,
        models: [],
        supportedEfforts: defaultEfforts,
        defaultEffort,
        probedAt,
      };
    }

    const fallbackProber =
      this.options.cliFallbackProber ?? probeSingleProviderViaCliFallback;
    try {
      const models = await fallbackProber(health.providerId, executablePath);
      return {
        providerId: health.providerId,
        available: true,
        executablePath,
        ...(health.version ? { version: health.version } : {}),
        acpSupported: health.acpSupported,
        probeSource: models.length > 0 ? 'cli_fallback' : 'acp',
        ...engineFields,
        ...(models[0] ? { defaultModel: models[0].id } : {}),
        models,
        supportedEfforts: defaultEfforts,
        defaultEffort,
        probedAt,
      };
    } catch {
      return {
        providerId: health.providerId,
        available: true,
        executablePath,
        ...(health.version ? { version: health.version } : {}),
        acpSupported: health.acpSupported,
        probeSource: 'acp',
        ...engineFields,
        models: [],
        supportedEfforts: defaultEfforts,
        defaultEffort,
        probedAt,
      };
    }
  }

  private resolveCustomProviders(): CustomAcpProvider[] {
    const fromConfig = this.options.providerConfig?.customAcpProviders ?? [];
    const fromGetter = this.options.getCustomAcpProviders?.() ?? [];
    if (fromConfig.length === 0 && fromGetter.length === 0) return [];
    const merged = new Map<string, CustomAcpProvider>();
    for (const p of fromConfig) merged.set(p.id, p);
    for (const p of fromGetter) merged.set(p.id, p);
    return [...merged.values()];
  }

  private buildApiProviderCatalogEntry(
    summary: ApiProviderPublicSummary,
    probedAt: string,
  ): ProviderCatalogEntry {
    const preset = getVendorPreset(summary.vendor);
    const enabledModels = summary.models.filter((m) => m.enabled);
    const hasRequiredKey = summary.hasApiKey || !preset.requiresApiKey;
    const available = summary.enabled && hasRequiredKey && enabledModels.length > 0;
    const error = !summary.enabled
      ? '已停用'
      : !hasRequiredKey
        ? '尚未配置 API Key'
        : enabledModels.length === 0
          ? '尚未启用任何模型'
          : undefined;

    const modelEfforts: ReasoningEffort[] = [];
    for (const model of enabledModels) {
      for (const e of model.supportedEfforts ?? []) {
        if (!modelEfforts.includes(e)) modelEfforts.push(e);
      }
    }
    const supportedEfforts =
      modelEfforts.length > 0 ? sortEfforts(modelEfforts) : [...preset.defaultEfforts];
    const defaultModel =
      summary.defaultModel && enabledModels.some((m) => m.id === summary.defaultModel)
        ? summary.defaultModel
        : enabledModels[0]?.id;
    const defaultEffort =
      summary.defaultEffort && supportedEfforts.includes(summary.defaultEffort)
        ? summary.defaultEffort
        : supportedEfforts.includes('high')
          ? 'high'
          : supportedEfforts[0];

    const models: ProviderModelOption[] = enabledModels.map((m) => ({
      id: m.id,
      name: m.name,
      locked: false,
      recommendedDefaultAllowed: isRecommendedDefaultAllowed(m.id, m.name, false, summary.id),
    }));

    return {
      providerId: summary.id,
      displayName: summary.name,
      available,
      acpSupported: false,
      probeSource: 'cli_fallback',
      runtimeKind: 'api-agent',
      supportsCoordinator: true,
      ...(defaultModel ? { defaultModel } : {}),
      models,
      supportedEfforts,
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(error ? { error } : {}),
      probedAt,
    };
  }

  private async probeAll(): Promise<ProviderCatalogEntry[]> {
    const generation = this.cacheGeneration;
    const customProviders = this.resolveCustomProviders();
    const customById = new Map<string, CustomAcpProvider>(
      customProviders.map((p) => [p.id, p]),
    );

    let healthList: ProviderHealth[];
    if (this.options.providerProber) {
      const baseHealth = await this.options.providerProber();
      const existingIds = new Set(baseHealth.map((h) => h.providerId));
      const missingCustom = customProviders.filter((p) => !existingIds.has(p.id));
      const customHealth = await Promise.all(
        missingCustom.map((p) => probeCustomAcpProvider(p)),
      );
      healthList = [...baseHealth, ...customHealth];
    } else {
      healthList = await probeProvidersHealth({
        ...(this.options.providerConfig ?? {}),
        customAcpProviders: customProviders,
      });
    }

    const cliResults = await Promise.all(
      healthList.map((h) => this.probeSingleEntry(h, customById.get(h.providerId))),
    );
    const apiSummaries = this.options.getApiProviders
      ? await this.options.getApiProviders()
      : [];
    const probedAt = new Date().toISOString();
    const apiResults = apiSummaries.map((summary) =>
      this.buildApiProviderCatalogEntry(summary, probedAt),
    );
    const results = [...cliResults, ...apiResults];
    if (generation === this.cacheGeneration) {
      if (!hasPoisonedEmptyCatalog(results)) {
        this.cachedRaw = results;
        this.cachedAtMs = Date.now();
        await this.saveDiskCache(results).catch(() => undefined);
      } else {
        this.cachedRaw = null;
        this.cachedAtMs = 0;
      }
    }
    return results;
  }

  getCachedCatalogSync(): ProviderCatalogEntry[] | null {
    return this.cachedRaw;
  }

  async warmDiskCache(): Promise<ProviderCatalogEntry[] | null> {
    if (this.cachedRaw) return this.cachedRaw;
    return this.loadDiskCache();
  }

  async getCatalog(
    options: { refresh?: boolean } = {},
  ): Promise<ProviderCatalogEntry[]> {
    const refresh = options.refresh === true;
    let raw: ProviderCatalogEntry[] | null = null;

    if (!refresh) {
      if (this.cachedRaw && Date.now() - this.cachedAtMs < this.cacheTtlMs) {
        raw = this.cachedRaw;
      } else {
        raw = await this.loadDiskCache();
      }
    }

    if (!raw) {
      if (!this.inflightProbe) {
        this.inflightProbe = this.probeAll().finally(() => {
          this.inflightProbe = null;
        });
      }
      raw = await this.inflightProbe;
    }

    const leaderboard = this.options.leaderboardService
      ? await this.options.leaderboardService.getSnapshot()
      : null;

    return enrichCatalogWithLeaderboard(raw, leaderboard?.entries ?? []);
  }
}
