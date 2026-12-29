import type {
  CliProviderId,
  LeaderboardEntry,
  ProviderCatalogEntry,
  ProviderModelOption,
} from '@switchboard/contracts';

export function findCatalogEntry(
  providers: ProviderCatalogEntry[] | undefined,
  providerId: CliProviderId,
): ProviderCatalogEntry | undefined {
  return providers?.find((entry) => entry.providerId === providerId);
}

/** 模型选项副标题：`#6 · 75.3分 · 0.10x Credit · 已锁定`。 */
export function modelOptionMeta(model: ProviderModelOption): string {
  const parts: string[] = [];
  if (model.aihotRank !== undefined && model.aihotScore !== undefined) {
    parts.push(`#${model.aihotRank} · ${formatScore(model.aihotScore)}分`);
  } else if (model.aihotScore !== undefined) {
    parts.push(`${formatScore(model.aihotScore)}分`);
  }
  if (model.creditLabel) {
    parts.push(model.creditLabel);
  } else if (model.creditMultiplier !== undefined) {
    parts.push(`${model.creditMultiplier}x Credit`);
  }
  if (model.locked) {
    parts.push('已锁定');
  }
  return parts.join(' · ');
}

export function modelOptionLabel(model: ProviderModelOption): string {
  const meta = modelOptionMeta(model);
  return meta ? `${model.name} · ${meta}` : model.name;
}

export function formatScore(score: number): string {
  return Number.isInteger(score) ? String(score) : score.toFixed(1);
}

export function creditShortLabel(model: ProviderModelOption): string | undefined {
  if (model.creditLabel) {
    return model.creditLabel.replace(/\s*Credit$/iu, '');
  }
  if (model.creditMultiplier !== undefined) {
    return `${model.creditMultiplier}x`;
  }
  return undefined;
}

export function isClaudePoolModel(model: ProviderModelOption): boolean {
  return /^claude(?:[-_.]|\b)/iu.test(model.id.trim()) || /\bclaude\b/iu.test(model.name);
}

export interface MatchedLocalModel {
  providerId: CliProviderId;
  model: ProviderModelOption;
}

/**
 * 按 AIHOT 榜单条目聚合本机已匹配的模型（含 CLI 与 Credit 倍率），
 * 供排行榜表格高亮本机可用 CLI 与倍率标签。
 */
export function buildLocalMatchesByRank(
  providers: ProviderCatalogEntry[] | undefined,
): Map<number, MatchedLocalModel[]> {
  const matches = new Map<number, MatchedLocalModel[]>();
  if (!providers) return matches;
  for (const entry of providers) {
    if (!entry.available) continue;
    for (const model of entry.models) {
      if (model.aihotRank === undefined) continue;
      const list = matches.get(model.aihotRank) ?? [];
      list.push({ providerId: entry.providerId, model });
      matches.set(model.aihotRank, list);
    }
  }
  return matches;
}

export function filterLeaderboardEntries(
  entries: LeaderboardEntry[],
  matchedRanks: Set<number>,
  filter: 'matched' | 'all',
): LeaderboardEntry[] {
  const sorted = [...entries].sort((a, b) => a.rank - b.rank);
  if (filter === 'matched') {
    return sorted.filter((entry) => matchedRanks.has(entry.rank));
  }
  return sorted.slice(0, 30);
}
