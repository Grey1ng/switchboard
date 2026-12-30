import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AihotLeaderboardService,
  ProviderCatalogService,
  createSwitchboardServer,
  matchModelToLeaderboard,
  parseAihotCodingMarkdown,
  type SwitchboardServerInstance,
} from './index.js';

function buildRealisticAihotCodingMarkdown(totalEntries = 95): string {
  const header = [
    '# AIHOT 编程大模型排行榜',
    '',
    '- 分类：编程（Coding）',
    '- 更新：2026-12-27 20:05（北京时间）',
    '',
    '| 名次 | 模型 | 厂商 | AIHOT 评分 | 上线日期 | 官方 API 价格（每百万 Token，输入 / 输出） |',
    '| --- | --- | --- | --- | --- | --- |',
  ];

  const featured: Array<[number, string, string, number, string, string]> = [
    [1, 'Claude Opus 5.6', 'Anthropic', 79.9, '2026-12-21', '¥26.72 / ¥133.58（$4 / $20）'],
    [2, 'Claude Fable 5.2', 'Anthropic', 79.4, '2026-11-09', '¥53.43 / ¥267.16（$8 / $40）'],
    [3, 'GPT-6.3 Astra', 'OpenAI', 78.4, '2026-12-11', '¥53.43 / ¥267.16（$8 / $40）'],
    [4, 'Claude Sonnet 5.6', 'Anthropic', 78.0, '2026-12-21', '¥13.36 / ¥66.79（$2 / $10）'],
    [5, 'Claude Opus 5.5', 'Anthropic', 76.5, '2026-09-22', '¥26.72 / ¥133.58（$4 / $20）'],
    [6, 'Gemini 4 Neon', 'Google', 75.3, '2026-10-15', '¥10.00 / ¥40.00'],
    [7, 'Gemini 4 Carbon', 'Google', 75.0, '2026-10-15', '¥8.00 / ¥32.00'],
    [8, 'Claude Sonnet 5.5', 'Anthropic', 73.9, '2026-09-22', '¥13.36 / ¥66.79'],
    [10, 'Gemini Helium', 'Google', 73.4, '2026-11-01', '¥3.00 / ¥12.00'],
    [16, 'Gemini 4 Hydrogen', 'Google', 71.3, '2026-10-15', '¥1.00 / ¥4.00'],
    [19, 'Kimi K3.2 Flash', 'Moonshot', 69.9, '2026-12-10', '¥1.00 / ¥4.00'],
    [20, 'DeepSeek V4.1 Flash 1214', 'DeepSeek', 69.1, '2026-12-14', '¥1.00 / ¥2.00'],
    [22, 'MiniMax-M4', 'MiniMax', 68.2, '2026-12-01', '¥2.00 / ¥8.00'],
    [23, 'Kimi K3.1 Pro', 'Moonshot', 68.0, '2026-11-12', '¥6.00 / ¥24.00'],
    [28, 'Qwen4 Max', 'Alibaba', 67.4, '2026-12-05', '¥4.00 / ¥16.00'],
    [31, 'Step 5', 'StepFun', 66.9, '2026-11-28', '¥2.00 / ¥8.00'],
  ];

  const byRank = new Map(featured.map((row) => [row[0], row]));
  const rows: string[] = [];
  for (let rank = 1; rank <= totalEntries; rank++) {
    const row = byRank.get(rank);
    if (row) {
      rows.push(`| ${row[0]} | ${row[1]} | ${row[2]} | ${row[3]} | ${row[4]} | ${row[5]} |`);
    } else {
      const score = Math.max(40, Number((78 - rank * 0.35).toFixed(1)));
      rows.push(`| ${rank} | Synthetic Coder ${rank} | Lab${rank % 5} | ${score} | 2026-06-01 | ¥2.00 / ¥6.00 |`);
    }
  }
  return [...header, ...rows].join('\n');
}

describe('AIHOT coding leaderboard & ProviderCatalogService', () => {
  const tempDirs: string[] = [];
  let server: SwitchboardServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('parses 95+ markdown rows accurately and matches local CLI models without false positives', () => {
    const md = buildRealisticAihotCodingMarkdown(95);
    const snapshot = parseAihotCodingMarkdown(md, '2026-12-27T14:00:00.000Z');

    expect(snapshot.entries).toHaveLength(95);
    expect(snapshot.updatedAtSource).toBe('2026-12-27 20:05（北京时间）');
    expect(snapshot.stale).toBe(false);

    // Exact & normalized matches across agy & qoderclicn models
    expect(matchModelToLeaderboard('gemini-4-neon', 'Gemini Neon', snapshot.entries)).toMatchObject({
      rank: 6,
      model: 'Gemini 4 Neon',
      score: 75.3,
    });
    expect(matchModelToLeaderboard('gemini-4-neon-high', undefined, snapshot.entries)).toMatchObject({
      rank: 6,
      model: 'Gemini 4 Neon',
      score: 75.3,
    });
    expect(matchModelToLeaderboard('kmodel', 'Kimi-K3.2-Flash', snapshot.entries)).toMatchObject({
      rank: 19,
      model: 'Kimi K3.2 Flash',
      score: 69.9,
    });
    // Opaque ID alias fallback when displayName is absent
    expect(matchModelToLeaderboard('kmodel', undefined, snapshot.entries)).toMatchObject({
      rank: 19,
      model: 'Kimi K3.2 Flash',
      score: 69.9,
    });
    expect(matchModelToLeaderboard('qmodel_latest', 'Qwen4-Max', snapshot.entries)).toMatchObject({
      rank: 28,
      model: 'Qwen4 Max',
      score: 67.4,
    });
    expect(matchModelToLeaderboard('mmodel_latest', 'MiniMax-M4', snapshot.entries)).toMatchObject({
      rank: 22,
      model: 'MiniMax-M4',
      score: 68.2,
    });
    expect(matchModelToLeaderboard('jmodel', 'Step-5', snapshot.entries)).toMatchObject({
      rank: 31,
      model: 'Step 5',
      score: 66.9,
    });
    expect(matchModelToLeaderboard('dmodel', 'DeepSeek-V4.1-Flash', snapshot.entries)).toMatchObject({
      rank: 20,
      model: 'DeepSeek V4.1 Flash 1214',
      score: 69.1,
    });
    expect(matchModelToLeaderboard('claude-opus-5-5', 'Claude Opus 5.5', snapshot.entries)).toMatchObject({
      rank: 5,
      model: 'Claude Opus 5.5',
      score: 76.5,
    });

    // Generic routing presets & non-leaderboard orchestrator models must NOT falsely match
    expect(matchModelToLeaderboard('auto', 'Auto (default)', snapshot.entries)).toBeUndefined();
    expect(matchModelToLeaderboard('fast', 'Fast', snapshot.entries)).toBeUndefined();
    expect(
      matchModelToLeaderboard('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', snapshot.entries),
    ).toBeUndefined();
  });

  it('persists disk cache, sends polite gzip/UA headers, respects 429 Retry-After, and falls back to disk cache when offline', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-aihot-cache-'));
    tempDirs.push(tempDir);
    const cachePath = path.join(tempDir, 'aihot-coding-leaderboard.json');

    const md = buildRealisticAihotCodingMarkdown(93);
    let capturedHeaders: Record<string, string> = {};
    let mode: 'ok' | 'offline' | '429' = 'ok';
    let fakeNow = Date.parse('2026-12-27T12:00:00.000Z');

    const fakeFetch: typeof fetch = async (_input, init) => {
      const hdrs = new Headers(init?.headers);
      capturedHeaders = {
        acceptEncoding: hdrs.get('accept-encoding') ?? '',
        userAgent: hdrs.get('user-agent') ?? '',
      };
      if (mode === 'offline') {
        throw new Error('ECONNREFUSED offline');
      }
      if (mode === '429') {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': '120' },
        });
      }
      return new Response(md, { status: 200, headers: { 'Content-Type': 'text/markdown' } });
    };

    const service1 = new AihotLeaderboardService({
      cachePath,
      fetchImpl: fakeFetch,
      now: () => fakeNow,
    });

    const first = await service1.sync();
    expect(first.synced).toBe(true);
    expect(first.snapshot.entries).toHaveLength(93);
    expect(first.snapshot.stale).toBe(false);
    expect(capturedHeaders.acceptEncoding).toContain('gzip');
    expect(capturedHeaders.userAgent).toBe('aihot-api/2.0.0');

    // New service instance simulating offline restart: must recover seamlessly from disk cache
    mode = 'offline';
    const service2 = new AihotLeaderboardService({
      cachePath,
      fetchImpl: fakeFetch,
      now: () => fakeNow + 3600_000,
    });
    const offlineSync = await service2.sync();
    expect(offlineSync.synced).toBe(false);
    expect(offlineSync.error).toContain('offline');
    expect(offlineSync.snapshot.stale).toBe(true);
    expect(offlineSync.snapshot.entries).toHaveLength(93);

    // 429 rate limit must record Retry-After and skip subsequent network call during cooldown
    mode = '429';
    let fetchCalls = 0;
    const service3 = new AihotLeaderboardService({
      cachePath,
      now: () => fakeNow,
      fetchImpl: async (...args) => {
        fetchCalls += 1;
        return fakeFetch(...args);
      },
    });
    const rl1 = await service3.sync();
    expect(rl1.synced).toBe(false);
    expect(rl1.rateLimitedUntil).toBeTruthy();
    expect(rl1.snapshot.entries).toHaveLength(93);
    expect(fetchCalls).toBe(1);

    // Immediate retry must short-circuit without calling fetch again
    const rl2 = await service3.sync();
    expect(rl2.synced).toBe(false);
    expect(rl2.rateLimitedUntil).toBe(rl1.rateLimitedUntil);
    expect(fetchCalls).toBe(1);
  });

  it('merges AIHOT coding scores and Credit multipliers in ProviderCatalogService, excludes claude-* by default, and serves protected HTTP endpoints', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-catalog-http-'));
    tempDirs.push(tempDir);

    const md = buildRealisticAihotCodingMarkdown(93);
    const leaderboardService = new AihotLeaderboardService({
      cachePath: path.join(tempDir, 'aihot.json'),
      fetchImpl: async () => new Response(md, { status: 200 }),
    });
    await leaderboardService.sync();

    const providerCatalogService = new ProviderCatalogService({
      cachePath: path.join(tempDir, 'catalog.json'),
      leaderboardService,
      providerProber: async () => [
        {
          providerId: 'agy',
          available: true,
          executablePath: 'C:\\bin\\agy.exe',
          version: '1.6.4',
          acpSupported: true,
          checkedAt: '2026-12-27T12:00:00.000Z',
        },
        {
          providerId: 'qoderclicn',
          available: true,
          executablePath: 'C:\\bin\\qoderclicn.exe',
          version: '1.2.6',
          acpSupported: true,
          checkedAt: '2026-12-27T12:00:00.000Z',
        },
      ],
      acpCatalogProber: async (providerId) => {
        if (providerId === 'agy') {
          return {
            defaultModel: 'gemini-4-neon',
            supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'high',
            models: [
              {
                id: 'gemini-4-neon',
                name: 'Gemini Neon',
                locked: false,
                recommendedDefaultAllowed: true,
              },
              {
                id: 'claude-opus-5-5',
                name: 'Claude Opus 5.5',
                locked: false,
                recommendedDefaultAllowed: false,
              },
            ],
          };
        }
        // Force CLI fallback for qoderclicn to test graceful downgrade
        throw new Error('simulated ACP probe failure');
      },
      cliFallbackProber: async () => [
        {
          id: 'kmodel',
          name: 'Kimi-K3.2-Flash',
          description: 'Reasoning · 0.10x Credit',
          creditMultiplier: 0.1,
          creditLabel: '0.10x Credit',
          locked: false,
          recommendedDefaultAllowed: true,
        },
      ],
    });

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      runtime: false,
      leaderboardService,
      providerCatalogService,
      enableLeaderboardAutoSync: false,
    });

    // Unauthorized request must be rejected by LocalAuthGuard
    expect((await fetch(`${server.baseUrl}/api/providers/catalog`)).status).toBe(401);
    expect((await fetch(`${server.baseUrl}/api/leaderboard/coding`)).status).toBe(401);
    expect((await fetch(`${server.baseUrl}/api/leaderboard/coding/sync`, { method: 'POST' })).status).toBe(401);

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
    };

    const lbRes = await fetch(`${server.baseUrl}/api/leaderboard/coding`, { headers });
    expect(lbRes.status).toBe(200);
    const lbJson = (await lbRes.json()) as {
      ok: boolean;
      leaderboard: { entries: Array<{ model: string; score: number }> };
    };
    expect(lbJson.ok).toBe(true);
    expect(lbJson.leaderboard.entries).toHaveLength(93);

    const catRes = await fetch(`${server.baseUrl}/api/providers/catalog?refresh=true`, { headers });
    expect(catRes.status).toBe(200);
    const catJson = (await catRes.json()) as {
      ok: boolean;
      providers: Array<{
        providerId: string;
        probeSource: string;
        models: Array<{
          id: string;
          recommendedDefaultAllowed: boolean;
          aihotRank?: number;
          aihotScore?: number;
          creditLabel?: string;
        }>;
      }>;
    };
    expect(catJson.ok).toBe(true);
    const agy = catJson.providers.find((p) => p.providerId === 'agy');
    expect(agy?.probeSource).toBe('acp');
    expect(agy?.models.find((m) => m.id === 'gemini-4-neon')).toMatchObject({
      recommendedDefaultAllowed: true,
      aihotRank: 6,
      aihotScore: 75.3,
    });
    expect(agy?.models.find((m) => m.id === 'claude-opus-5-5')).toMatchObject({
      recommendedDefaultAllowed: false,
      aihotRank: 5,
      aihotScore: 76.5,
    });

    const qoder = catJson.providers.find((p) => p.providerId === 'qoderclicn');
    expect(qoder?.probeSource).toBe('cli_fallback');
    expect(qoder?.models.find((m) => m.id === 'kmodel')).toMatchObject({
      creditLabel: '0.10x Credit',
      aihotRank: 19,
      aihotScore: 69.9,
    });
  });

  it('self-heals poisoned empty disk cache (available: true, models: []) and refuses to overwrite healthy disk cache on transient empty probe', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-catalog-poison-'));
    tempDirs.push(tempDir);
    const cachePath = path.join(tempDir, 'provider-catalog.json');

    // 1. Seed a poisoned disk cache with available=true & models=[]
    const poisonedPayload = {
      savedAt: new Date().toISOString(),
      providers: [
        {
          providerId: 'agy',
          available: true,
          version: '1.6.4',
          acpSupported: true,
          probeSource: 'unavailable',
          models: [],
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
          probedAt: new Date().toISOString(),
        },
      ],
    };
    await fs.writeFile(cachePath, JSON.stringify(poisonedPayload, null, 2), 'utf8');

    let probeMode: 'healthy' | 'empty' = 'healthy';
    let probeCalls = 0;

    const service1 = new ProviderCatalogService({
      cachePath,
      providerProber: async () => [
        {
          providerId: 'agy',
          available: true,
          executablePath: 'C:\\bin\\agy.exe',
          version: '1.6.4',
          acpSupported: true,
          checkedAt: new Date().toISOString(),
        },
      ],
      acpCatalogProber: async () => {
        probeCalls += 1;
        if (probeMode === 'empty') {
          return {
            supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'high',
            models: [],
          };
        }
        return {
          defaultModel: 'gemini-4-neon',
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
          models: [
            {
              id: 'gemini-4-neon',
              name: 'Gemini Neon',
              locked: false,
              recommendedDefaultAllowed: true,
            },
          ],
        };
      },
      cliFallbackProber: async () => [],
    });

    // Poisoned disk cache must be discarded automatically -> triggers live re-probe
    const healed = await service1.getCatalog();
    expect(probeCalls).toBe(1);
    expect(healed[0]?.models.map((m) => m.id)).toEqual(['gemini-4-neon']);

    // Disk cache should now contain the healthy catalog
    const savedHealthyRaw = JSON.parse(await fs.readFile(cachePath, 'utf8')) as {
      providers: Array<{ models: Array<{ id: string }> }>;
    };
    expect(savedHealthyRaw.providers[0]?.models.map((m) => m.id)).toEqual(['gemini-4-neon']);

    // 2. Transient refresh probe returning empty models must NOT overwrite healthy disk cache
    // and must NOT pin empty models into memory TTL
    probeMode = 'empty';
    const transientEmpty = await service1.getCatalog({ refresh: true });
    expect(transientEmpty[0]?.models).toHaveLength(0);

    const diskAfterEmpty = JSON.parse(await fs.readFile(cachePath, 'utf8')) as {
      providers: Array<{ models: Array<{ id: string }> }>;
    };
    expect(diskAfterEmpty.providers[0]?.models.map((m) => m.id)).toEqual(['gemini-4-neon']);

    // Subsequent non-refresh call recovers healthy models from disk (not stuck with empty memory cache)
    const recoveredFromDisk = await service1.getCatalog();
    expect(recoveredFromDisk[0]?.models.map((m) => m.id)).toEqual(['gemini-4-neon']);
  });
});

describe('CP-2.5 multi-engine catalog & credit parsing', () => {
  const localDirs: string[] = [];

  afterEach(async () => {
    while (localDirs.length > 0) {
      const d = localDirs.pop()!;
      await fs.rm(d, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('parseCreditMultiplier 兼容两种倍率格式与 x0.00 边界', async () => {
    const { parseCreditMultiplier } = await import('./provider-catalog.js');
    expect(parseCreditMultiplier('0.30x Credit')).toEqual({ creditMultiplier: 0.3, creditLabel: '0.30x Credit' });
    expect(parseCreditMultiplier('x0.29 credits')).toEqual({ creditMultiplier: 0.29, creditLabel: '0.29x Credit' });
    expect(parseCreditMultiplier('x0.00 credits')).toEqual({ creditMultiplier: 0, creditLabel: '0.00x Credit' });
    expect(parseCreditMultiplier('免费')).toEqual({});
  });

  it('WorkBuddy legacyModels.availableModels 解析 credits 标签与 _meta.effortOptions 思考档位', async () => {
    const { parseAcpConfigOptions } = await import('./provider-catalog.js');
    const parsed = parseAcpConfigOptions(
      'workbuddy',
      [
        {
          id: 'thought_level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'enabled',
          options: [
            { value: 'enabled', name: '开启思考' },
            { value: 'disabled', name: '关闭思考' },
          ],
          _meta: { effortOptions: ['low', 'medium', 'high', 'xhigh'] },
        },
      ],
      {
        availableModels: [
          {
            modelId: 'claude-4-5-sonnet',
            name: 'Claude-4.5-Sonnet',
            description: '1x Credit',
            _meta: { credits: 'x0.29 credits', effortOptions: ['medium', 'high'] },
          },
          {
            modelId: 'gemini-4-neon',
            name: 'Gemini 4 Neon',
            description: '0.30x Credit',
            _meta: { credits: '0.30x Credit', effortOptions: ['low', 'high'] },
          },
        ],
      },
    );
    expect(parsed.models).toHaveLength(2);
    expect(parsed.models[0]).toMatchObject({
      id: 'claude-4-5-sonnet',
      creditMultiplier: 0.29,
      creditLabel: '0.29x Credit',
    });
    expect(parsed.supportedEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(parsed.models[1]).toMatchObject({ id: 'gemini-4-neon', creditMultiplier: 0.3, creditLabel: '0.30x Credit' });
  });

  it('parseDoubaoModelListOutput 剥离 [cli-chat] 日志行并解析 21 个模型的 efforts 与 default_effort', async () => {
    const { parseDoubaoModelListOutput } = await import('./provider-catalog.js');
    const models = Array.from({ length: 21 }, (_, i) => ({
      id: `doubao-model-${i + 1}`,
      name: `豆包模型 ${i + 1}`,
      efforts: ['low', 'medium', 'high'],
      default_effort: 'high',
      ...(i === 0 ? { description: '旗舰模型' } : {}),
    }));
    const stdout = [
      '[cli-chat] {"level":"info","msg":"loading config"}',
      'some non-json banner text',
      JSON.stringify({ result: { models } }),
    ].join('\n');
    const parsed = parseDoubaoModelListOutput(stdout);
    expect(parsed.models).toHaveLength(21);
    expect(parsed.models[0]).toMatchObject({
      id: 'doubao-model-1',
      name: '豆包模型 1',
    });
    expect(parsed.supportedEfforts).toEqual(['low', 'medium', 'high']);
    expect(parsed.defaultEffort).toBe('high');
  });

  it('doubao 目录 ACP 模型与 model list 合并；ACP 失败回退 cli_fallback；双失败不抛错', async () => {
    const { ProviderCatalogService: CatalogSvc } = await import('./provider-catalog.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-doubao-cat-'));
    localDirs.push(dir);

    const doubaoHealth = {
      providerId: 'doubao' as const,
      available: true,
      executablePath: 'C:/doubao/doubao.cmd',
      version: '2.42.1',
      acpSupported: true,
      runtimeKind: 'acp-cli' as const,
      supportsCoordinator: true,
      checkedAt: new Date().toISOString(),
    };
    const mlResult: import('./provider-catalog.js').DoubaoModelListParseResult = {
      models: Array.from({ length: 21 }, (_, i) => ({
        id: `m-${i + 1}`,
        name: `Model ${i + 1}`,
        locked: false,
        recommendedDefaultAllowed: true,
      })),
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    };

    const mergedSvc = new CatalogSvc({
      cachePath: path.join(dir, 'merged.json'),
      providerProber: async () => [doubaoHealth],
      acpCatalogProber: async () => ({
        models: [{ id: 'm-1', name: 'Model 1', locked: false, recommendedDefaultAllowed: true }],
        supportedEfforts: ['low', 'medium', 'high'],
      }),
      doubaoModelListProber: async () => mlResult,
    });
    const merged = await mergedSvc.getCatalog();
    expect(merged[0]).toMatchObject({ providerId: 'doubao', probeSource: 'acp', runtimeKind: 'acp-cli', supportsCoordinator: true, supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'high' });
    expect(merged[0]!.models).toHaveLength(21);

    const fallbackSvc = new CatalogSvc({
      cachePath: path.join(dir, 'fallback.json'),
      providerProber: async () => [doubaoHealth],
      acpCatalogProber: async () => {
        throw new Error('doubao acp handshake timeout');
      },
      doubaoModelListProber: async () => mlResult,
    });
    const fallback = await fallbackSvc.getCatalog();
    expect(fallback[0]).toMatchObject({ providerId: 'doubao', probeSource: 'cli_fallback', defaultModel: 'm-1', defaultEffort: 'high' });
    expect(fallback[0]!.models).toHaveLength(21);

    const brokenSvc = new CatalogSvc({
      cachePath: path.join(dir, 'broken.json'),
      providerProber: async () => [doubaoHealth],
      acpCatalogProber: async () => {
        throw new Error('acp down');
      },
      doubaoModelListProber: async () => {
        throw new Error('auth_unavailable');
      },
    });
    const broken = await brokenSvc.getCatalog();
    expect(broken[0]).toMatchObject({ providerId: 'doubao', probeSource: 'unavailable', models: [] });
    expect(broken[0]!.error).toContain('auth_unavailable');
  });

  it('TRAE client-bridge 目录标记 bridge 来源且不被空目录毒化检测误判；模型可富化 AIHOT', async () => {
    const { ProviderCatalogService: CatalogSvc, TRAE_BRIDGE_MODEL_ID, hasPoisonedEmptyCatalog } =
      await import('./provider-catalog.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-trae-cat-'));
    localDirs.push(dir);

    const leaderboard = new AihotLeaderboardService({
      cachePath: path.join(dir, 'aihot.json'),
      fetchImpl: (async () => new Response(buildRealisticAihotCodingMarkdown(95), { status: 200 })) as typeof fetch,
    });
    await leaderboard.sync();

    const traeHealth = {
      providerId: 'trae' as const,
      available: true,
      executablePath: 'C:/Trae CN/Trae CN.exe',
      version: 'desktop-bridge',
      acpSupported: false,
      runtimeKind: 'client-bridge' as const,
      supportsCoordinator: false,
      checkedAt: new Date().toISOString(),
    };
    const svc = new CatalogSvc({
      cachePath: path.join(dir, 'catalog.json'),
      providerProber: async () => [traeHealth],
      leaderboardService: leaderboard,
    });
    const catalog = await svc.getCatalog();
    expect(catalog[0]).toMatchObject({
      providerId: 'trae',
      probeSource: 'bridge',
      acpSupported: false,
      runtimeKind: 'client-bridge',
      supportsCoordinator: false,
      defaultModel: TRAE_BRIDGE_MODEL_ID,
    });
    expect(catalog[0]!.models[0]?.id).toBe(TRAE_BRIDGE_MODEL_ID);
    expect(hasPoisonedEmptyCatalog(catalog)).toBe(false);
    expect(hasPoisonedEmptyCatalog([{ ...catalog[0]!, models: [] }])).toBe(false);

    // AIHOT enrichment on multi-engine models
    const agySvc = new CatalogSvc({
      cachePath: path.join(dir, 'agy-catalog.json'),
      providerProber: async () => [
        {
          providerId: 'workbuddy',
          available: true,
          executablePath: 'C:/wb/codebuddy.cmd',
          version: '2.192.0',
          acpSupported: true,
          checkedAt: new Date().toISOString(),
        },
      ],
      acpCatalogProber: async () => ({
        models: [{ id: 'custom-id-1', name: 'Gemini 4 Neon', locked: false, recommendedDefaultAllowed: true }],
        supportedEfforts: ['low', 'medium', 'high'],
      }),
      leaderboardService: leaderboard,
    });
    const enriched = await agySvc.getCatalog();
    expect(enriched[0]!.models[0]).toMatchObject({
      id: 'custom-id-1',
      aihotRank: 6,
      aihotScore: 75.3,
      aihotMatchedModel: 'Gemini 4 Neon',
    });
  });

  it('TASK-017: isRecommendedDefaultAllowed 仅在 agy 下排除 claude-*，claude/opencode/api 渠道正常推荐，且自定义 ACP 空模型不触发毒化', async () => {
    const {
      isRecommendedDefaultAllowed,
      parseAcpConfigOptions,
      hasPoisonedEmptyCatalog,
      ProviderCatalogService: CatalogSvc,
    } = await import('./provider-catalog.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-task017-cat-'));
    localDirs.push(dir);

    // 1. agy excludes claude-* to protect small pool, other providers allow non-locked Claude models
    expect(isRecommendedDefaultAllowed('claude-opus-4-6', 'Claude Opus 4.6', false, 'agy')).toBe(false);
    expect(isRecommendedDefaultAllowed('claude-sonnet-5-6', 'Claude Sonnet 5.6', false, 'agy')).toBe(false);
    expect(isRecommendedDefaultAllowed('gemini-4-neon', 'Gemini Neon', false, 'agy')).toBe(true);
    expect(isRecommendedDefaultAllowed('claude-opus-4-6', 'Claude Opus 4.6', false, 'claude')).toBe(true);
    expect(isRecommendedDefaultAllowed('claude-sonnet-4-6', 'Claude Sonnet 4.6', false, 'opencode')).toBe(true);
    expect(isRecommendedDefaultAllowed('claude-opus-4-6', 'Claude Opus 4.6', false, 'api:anthropic')).toBe(true);
    expect(isRecommendedDefaultAllowed('claude-opus-4-6', 'Claude Opus 4.6', false, 'custom-acp:my-agent')).toBe(true);
    // Locked models are ALWAYS excluded across all providers
    expect(isRecommendedDefaultAllowed('claude-opus-4-6', 'Claude Opus 4.6', true, 'claude')).toBe(false);

    const agyParsed = parseAcpConfigOptions('agy', [
      {
        id: 'model',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini Neon' },
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
        ],
      },
    ]);
    expect(agyParsed.models.find((m) => m.id === 'claude-opus-4-6')?.recommendedDefaultAllowed).toBe(false);
    expect(agyParsed.models.find((m) => m.id === 'gemini-4-neon')?.recommendedDefaultAllowed).toBe(true);

    const claudeParsed = parseAcpConfigOptions('claude', [
      {
        id: 'model',
        currentValue: 'claude-sonnet-4-6',
        options: [{ value: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
      },
    ]);
    expect(claudeParsed.models.find((m) => m.id === 'claude-opus-4-6')?.recommendedDefaultAllowed).toBe(true);

    // 2. Headless claude/codex get curated models (cli_fallback, supportsCoordinator=false), and empty custom-acp is NOT poisoned
    const leaderboard = new AihotLeaderboardService({
      cachePath: path.join(dir, 'aihot.json'),
      fetchImpl: (async () => new Response(buildRealisticAihotCodingMarkdown(95), { status: 200 })) as typeof fetch,
    });
    await leaderboard.sync();

    const svc = new CatalogSvc({
      cachePath: path.join(dir, 'catalog.json'),
      leaderboardService: leaderboard,
      providerProber: async () => [
        {
          providerId: 'claude',
          available: true,
          executablePath: 'C:\\bin\\claude.exe',
          version: '1.2.0',
          acpSupported: false,
          runtimeKind: 'headless-cli',
          supportsCoordinator: false,
          checkedAt: new Date().toISOString(),
        },
        {
          providerId: 'codex',
          available: true,
          executablePath: 'C:\\bin\\codex.exe',
          version: '0.50.0',
          acpSupported: false,
          runtimeKind: 'headless-cli',
          supportsCoordinator: false,
          checkedAt: new Date().toISOString(),
        },
        {
          providerId: 'custom-acp:my-agent',
          displayName: '自建 ACP 代理',
          available: true,
          executablePath: 'C:\\bin\\my-agent.cmd',
          version: 'custom-acp',
          acpSupported: true,
          runtimeKind: 'acp-cli',
          supportsCoordinator: true,
          checkedAt: new Date().toISOString(),
        },
      ],
      acpCatalogProber: async () => ({ models: [], supportedEfforts: ['low', 'medium', 'high'] }),
    });

    const entries = await svc.getCatalog();
    const claudeEntry = entries.find((e) => e.providerId === 'claude')!;
    expect(claudeEntry).toMatchObject({
      runtimeKind: 'headless-cli',
      supportsCoordinator: false,
      probeSource: 'cli_fallback',
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(claudeEntry.models.length).toBeGreaterThanOrEqual(3);
    expect(claudeEntry.models.every((m) => m.recommendedDefaultAllowed)).toBe(true);

    const codexEntry = entries.find((e) => e.providerId === 'codex')!;
    expect(codexEntry).toMatchObject({
      runtimeKind: 'headless-cli',
      supportsCoordinator: false,
      probeSource: 'cli_fallback',
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(codexEntry.models.length).toBeGreaterThanOrEqual(3);

    const customEntry = entries.find((e) => e.providerId === 'custom-acp:my-agent')!;
    expect(customEntry.displayName).toBe('自建 ACP 代理');
    expect(customEntry.models).toEqual([]);
    expect(hasPoisonedEmptyCatalog(entries)).toBe(false);
  });
});

describe('TASK-023 ProviderCatalogService slash commands persistence', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('persists ACP-probed commands (agy and doubao) to disk and reloads them via warmDiskCache without probing', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-catalog-cmd-'));
    tempDirs.push(tempDir);
    const cachePath = path.join(tempDir, 'provider-catalog.json');
    const commands = [
      { name: 'grill', description: '需求澄清技能', inputHint: '<需求>', source: 'acp' as const },
      { name: 'review', description: '代码审查技能', source: 'acp' as const },
    ];
    const doubaoCommands = [
      { name: 'doubao-skill', description: '豆包斜杠技能', source: 'acp' as const },
    ];

    const service1 = new ProviderCatalogService({
      cachePath,
      providerProber: async () => [
        {
          providerId: 'agy',
          available: true,
          executablePath: 'C:\\bin\\agy.exe',
          acpSupported: true,
          checkedAt: new Date().toISOString(),
        },
        {
          providerId: 'doubao',
          available: true,
          executablePath: 'C:\\bin\\doubao.exe',
          acpSupported: true,
          runtimeKind: 'acp-cli',
          checkedAt: new Date().toISOString(),
        },
      ],
      acpCatalogProber: async (providerId) => ({
        defaultModel: 'gemini-4-neon',
        supportedEfforts: ['low', 'medium', 'high'],
        models: [
          {
            id: 'gemini-4-neon',
            name: 'Gemini Neon',
            locked: false,
            recommendedDefaultAllowed: true,
          },
        ],
        commands: providerId === 'doubao' ? doubaoCommands : commands,
      }),
    });

    const probed = await service1.getCatalog();
    expect(probed.find((e) => e.providerId === 'agy')?.commands).toEqual(commands);
    expect(probed.find((e) => e.providerId === 'doubao')?.commands).toEqual(doubaoCommands);
    expect(service1.getCachedCatalogSync()).toBeTruthy();

    const onDisk = JSON.parse(await fs.readFile(cachePath, 'utf8')) as {
      providers: Array<{ providerId: string; commands?: Array<{ name: string }> }>;
    };
    expect(onDisk.providers.find((p) => p.providerId === 'agy')?.commands).toHaveLength(2);
    expect(onDisk.providers.find((p) => p.providerId === 'doubao')?.commands).toHaveLength(1);

    let restartProbes = 0;
    const service2 = new ProviderCatalogService({
      cachePath,
      providerProber: async () => {
        restartProbes += 1;
        return [];
      },
    });
    expect(service2.getCachedCatalogSync()).toBeNull();
    const warmed = await service2.warmDiskCache();
    expect(restartProbes).toBe(0);
    expect(warmed?.find((e) => e.providerId === 'agy')?.commands).toEqual(commands);
    expect(service2.getCachedCatalogSync()).toEqual(warmed);
    // Second call returns in-memory cache immediately.
    expect(await service2.warmDiskCache()).toBe(warmed);

    // Legacy disk cache without `commands` still loads cleanly (not treated as poisoned).
    const legacyProviders = onDisk.providers.map((p) => {
      const rest: Record<string, unknown> = { ...(p as unknown as Record<string, unknown>) };
      delete rest.commands;
      return rest;
    });
    await fs.writeFile(
      cachePath,
      JSON.stringify({ savedAt: new Date().toISOString(), providers: legacyProviders }),
      'utf8',
    );
    const service3 = new ProviderCatalogService({ cachePath });
    const legacyWarmed = await service3.warmDiskCache();
    expect(legacyWarmed).not.toBeNull();
    expect(legacyWarmed).toHaveLength(2);
    expect(legacyWarmed?.every((e) => e.commands === undefined)).toBe(true);
    expect(service3.getCachedCatalogSync()).toEqual(legacyWarmed);
  });
});
