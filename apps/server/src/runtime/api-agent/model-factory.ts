import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import type {
  ApiProviderChannel,
  ApiProviderVendor,
  ReasoningEffort,
} from '@switchboard/contracts';
import { getVendorPreset, resolveChannelBaseUrl } from './vendor-presets.js';

export type LanguageModelFactory = (
  channel: ApiProviderChannel,
  modelId: string,
  apiKey?: string,
) => LanguageModel;

export function apiProviderSecretName(channelId: string): string {
  return `api-provider:${channelId}`;
}

export function createLanguageModel(
  channel: ApiProviderChannel,
  modelId: string,
  apiKey?: string,
): LanguageModel {
  const preset = getVendorPreset(channel.vendor);
  const baseURL = resolveChannelBaseUrl(channel);
  const trimmedKey = apiKey?.trim() || undefined;

  if (preset.requiresApiKey && !trimmedKey) {
    throw new Error(`直连 API 渠道「${channel.name}」(${channel.id}) 尚未配置 API Key`);
  }

  switch (preset.sdkKind) {
    case 'openai': {
      const openai = createOpenAI({
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        ...(baseURL ? { baseURL } : {}),
      });
      return openai(modelId);
    }
    case 'anthropic': {
      const anthropic = createAnthropic({
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        ...(baseURL ? { baseURL } : {}),
      });
      return anthropic(modelId);
    }
    case 'google': {
      const google = createGoogleGenerativeAI({
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        ...(baseURL ? { baseURL } : {}),
      });
      return google(modelId);
    }
    case 'openai-compatible': {
      if (!baseURL) {
        throw new Error(`直连 API 渠道「${channel.name}」(${channel.id}) 缺少 Base URL`);
      }
      const compat = createOpenAICompatible({
        name: channel.vendor,
        baseURL,
        apiKey: trimmedKey ?? 'ollama',
      });
      return compat.chatModel(modelId);
    }
  }
}

const ANTHROPIC_THINKING_BUDGETS: Record<ReasoningEffort, number> = {
  low: 2048,
  medium: 6144,
  high: 16384,
  xhigh: 32768,
};

const GOOGLE_THINKING_BUDGETS: Record<ReasoningEffort, number> = {
  low: 1024,
  medium: 4096,
  high: 12288,
  xhigh: 24576,
};

/**
 * Maps Switchboard's 4-level ReasoningEffort to vendor-native Vercel AI SDK `providerOptions`.
 */
export function buildReasoningProviderOptions(
  vendor: ApiProviderVendor,
  effort?: ReasoningEffort,
): Record<string, Record<string, unknown>> | undefined {
  if (!effort) return undefined;
  const preset = getVendorPreset(vendor);

  switch (preset.sdkKind) {
    case 'openai':
      return {
        openai: {
          reasoningEffort: effort === 'xhigh' ? 'high' : effort,
        },
      };
    case 'anthropic':
      return {
        anthropic: {
          thinking: {
            type: 'enabled',
            budgetTokens: ANTHROPIC_THINKING_BUDGETS[effort],
          },
        },
      };
    case 'google':
      return {
        google: {
          thinkingConfig: {
            thinkingBudget: GOOGLE_THINKING_BUDGETS[effort],
            includeThoughts: true,
          },
        },
      };
    case 'openai-compatible':
      return {
        [vendor]: {
          reasoningEffort: effort === 'xhigh' ? 'high' : effort,
        },
      };
  }
}
