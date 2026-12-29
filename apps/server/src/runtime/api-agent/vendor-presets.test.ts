import { describe, expect, it, vi } from 'vitest';
import { API_PROVIDER_VENDORS, type ApiProviderChannel, type LeaderboardEntry } from '@switchboard/contracts';
import {
  API_PROVIDER_VENDOR_PRESETS,
  apiProviderSecretName,
  buildReasoningProviderOptions,
  createLanguageModel,
  fetchRemoteModels,
  getVendorPreset,
  redactSecretText,
} from './index.js';

const NOW = '2026-12-29T10:00:00.000Z';

function makeChannel(overrides: Partial<ApiProviderChannel> = {}): ApiProviderChannel {
  return {
    id: 'api:test-chan',
    name: '测试渠道',
    vendor: 'openai',
    enabled: true,
    models: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('TASK-019 13 类直连 API 厂商预设、模型工厂与远端模型拉取', () => {
  it('defines complete presets for all 13 vendors with accurate requiresApiKey and SDK kinds', () => {
    expect(API_PROVIDER_VENDOR_PRESETS).toHaveLength(13);
    const presetVendors = API_PROVIDER_VENDOR_PRESETS.map((p) => p.vendor);
    expect(presetVendors).toEqual([...API_PROVIDER_VENDORS]);

    expect(getVendorPreset('openai').sdkKind).toBe('openai');
    expect(getVendorPreset('anthropic').sdkKind).toBe('anthropic');
    expect(getVendorPreset('google').sdkKind).toBe('google');
    expect(getVendorPreset('deepseek').sdkKind).toBe('openai-compatible');
    expect(getVendorPreset('ollama').requiresApiKey).toBe(false);
    expect(getVendorPreset('custom').requiresApiKey).toBe(false);
    expect(getVendorPreset('openai').requiresApiKey).toBe(true);
    expect(getVendorPreset('anthropic').requiresApiKey).toBe(true);
    expect(apiProviderSecretName('api:openai-1')).toBe('api-provider:api:openai-1');
  });

  it('instantiates Vercel AI SDK models for openai, anthropic, google, deepseek, and keyless ollama', () => {
    const openaiModel = createLanguageModel(makeChannel({ vendor: 'openai' }), 'gpt-5.4', 'sk-openai');
    expect(openaiModel).toBeTruthy();

    const anthropicModel = createLanguageModel(
      makeChannel({ vendor: 'anthropic' }),
      'claude-sonnet-4-6',
      'sk-ant',
    );
    expect(anthropicModel).toBeTruthy();

    const googleModel = createLanguageModel(
      makeChannel({ vendor: 'google' }),
      'gemini-2.5-pro',
      'AIza-test',
    );
    expect(googleModel).toBeTruthy();

    const deepseekModel = createLanguageModel(
      makeChannel({ vendor: 'deepseek' }),
      'deepseek-reasoner',
      'sk-ds',
    );
    expect(deepseekModel).toBeTruthy();

    // Ollama allows keyless instantiation
    const ollamaModel = createLanguageModel(
      makeChannel({ vendor: 'ollama' }),
      'qwen2.5-coder:32b',
    );
    expect(ollamaModel).toBeTruthy();

    // Missing required key or missing base URL fails clearly
    expect(() =>
      createLanguageModel(makeChannel({ vendor: 'openai' }), 'gpt-5.4'),
    ).toThrow(/API Key/);
    expect(() =>
      createLanguageModel(makeChannel({ vendor: 'custom', baseUrl: undefined }), 'local-model'),
    ).toThrow(/Base URL/);
  });

  it('maps ReasoningEffort to vendor-native providerOptions', () => {
    expect(buildReasoningProviderOptions('openai', 'xhigh')).toEqual({
      openai: { reasoningEffort: 'high' },
    });
    expect(buildReasoningProviderOptions('anthropic', 'high')).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 16384 } },
    });
    expect(buildReasoningProviderOptions('google', 'medium')).toEqual({
      google: { thinkingConfig: { thinkingBudget: 4096, includeThoughts: true } },
    });
    expect(buildReasoningProviderOptions('deepseek', 'low')).toEqual({
      deepseek: { reasoningEffort: 'low' },
    });
    expect(buildReasoningProviderOptions('openai', undefined)).toBeUndefined();
  });

  it('fetches OpenAI / Anthropic / Google / Ollama models, enriches with AIHOT leaderboard, and redacts keys in errors', async () => {
    const leaderboard: LeaderboardEntry[] = [
      { rank: 1, model: 'Claude Sonnet 4.6', vendor: 'Anthropic', score: 82.4 },
      { rank: 2, model: 'GPT-5.4', vendor: 'OpenAI', score: 81.1 },
    ];

    // 1. OpenAI-compatible /models
    const openaiFetch = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.openai.com/v1/models');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-live-1234');
      return new Response(
        JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'gpt-4.1-mini' }] }),
        { status: 200 },
      );
    });
    const openaiRes = await fetchRemoteModels(
      { vendor: 'openai' },
      'sk-live-1234',
      { fetchImpl: openaiFetch, leaderboardEntries: leaderboard },
    );
    expect(openaiRes.fetchedCount).toBe(2);
    expect(openaiRes.matchedCount).toBeGreaterThanOrEqual(1);
    const gpt54 = openaiRes.models.find((m) => m.id === 'gpt-5.4');
    expect(gpt54?.aihotRank).toBe(2);
    expect(gpt54?.aihotScore).toBe(81.1);

    // 2. Anthropic /models with x-api-key + anthropic-version
    const anthropicFetch = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.anthropic.com/v1/models');
      const hdrs = init?.headers as Record<string, string>;
      expect(hdrs['x-api-key']).toBe('sk-ant-secret');
      expect(hdrs['anthropic-version']).toBe('2023-06-01');
      return new Response(
        JSON.stringify({ data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' }] }),
        { status: 200 },
      );
    });
    const antRes = await fetchRemoteModels(
      { vendor: 'anthropic' },
      'sk-ant-secret',
      { fetchImpl: anthropicFetch, leaderboardEntries: leaderboard },
    );
    expect(antRes.models.find((m) => m.id === 'claude-sonnet-4-6')?.aihotRank).toBe(1);

    // 3. Ollama /api/tags (no key required)
    const ollamaFetch = vi.fn(async (url: string) => {
      expect(url).toBe('http://127.0.0.1:11434/api/tags');
      return new Response(
        JSON.stringify({ models: [{ name: 'qwen2.5-coder:14b' }, { name: 'llama3.3:70b' }] }),
        { status: 200 },
      );
    });
    const ollamaRes = await fetchRemoteModels({ vendor: 'ollama' }, undefined, {
      fetchImpl: ollamaFetch,
    });
    expect(ollamaRes.models.some((m) => m.id === 'qwen2.5-coder:14b')).toBe(true);

    // 4. Google error message MUST redact ?key=... and raw secret
    const googleSecret = 'AIzaSySECRET-KEY-NEVER-LOG-999';
    const googleFailFetch = vi.fn(async (url: string) => {
      throw new Error(`network failure reaching ${url} with ${googleSecret}`);
    });
    await expect(
      fetchRemoteModels({ vendor: 'google' }, googleSecret, { fetchImpl: googleFailFetch }),
    ).rejects.toSatisfy((err: Error) => {
      expect(err.message).not.toContain(googleSecret);
      expect(err.message).toContain('[REDACTED]');
      return true;
    });

    expect(
      redactSecretText('Failed Bearer sk-abcd12345678 and ?key=mysecret', ['mysecret']),
    ).toBe('Failed Bearer [REDACTED] and ?key=[REDACTED]');
  });
});
