import type { AcpNormalizedUpdate, AcpSlashCommand } from '@switchboard/contracts';

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface AcpPermissionRequest {
  requestId: string | number;
  sessionId: string;
  title: string;
  toolCallId?: string;
  toolKind?: string;
  options: AcpPermissionOption[];
  rawInput?: unknown;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') {
      return obj.text;
    }
    if (Array.isArray(obj.content)) {
      return obj.content.map(extractTextContent).join('');
    }
  }
  if (Array.isArray(content)) {
    return content.map(extractTextContent).join('');
  }
  return '';
}

export function normalizeSessionUpdate(
  params: Record<string, unknown>,
  now: string = new Date().toISOString(),
): AcpNormalizedUpdate[] {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : 'unknown';
  const update = (params.update ?? params) as Record<string, unknown>;
  const updateType =
    typeof update.sessionUpdate === 'string'
      ? update.sessionUpdate
      : typeof update.type === 'string'
        ? update.type
        : 'unknown';

  switch (updateType) {
    case 'agent_thought_chunk':
    case 'thinking': {
      const text = extractTextContent(update.content ?? update.text);
      return [{ sessionId, kind: 'thinking', text, timestamp: now }];
    }

    case 'agent_message_chunk':
    case 'assistant_delta': {
      const text = extractTextContent(update.content ?? update.text);
      return [{ sessionId, kind: 'assistant_delta', text, timestamp: now }];
    }

    case 'tool_call': {
      const toolCallId =
        typeof update.toolCallId === 'string' ? update.toolCallId : `tool-${Date.now()}`;
      const title = typeof update.title === 'string' ? update.title : 'Tool call';
      const toolKind = typeof update.kind === 'string' ? update.kind : undefined;
      return [
        {
          sessionId,
          kind: 'tool_started',
          toolCallId,
          title,
          toolKind,
          input: update.rawInput ?? update.input,
          timestamp: now,
        },
      ];
    }

    case 'tool_call_update': {
      const results: AcpNormalizedUpdate[] = [];
      const toolCallId =
        typeof update.toolCallId === 'string' ? update.toolCallId : `tool-${Date.now()}`;
      const status = typeof update.status === 'string' ? update.status : undefined;

      if (Array.isArray(update.content)) {
        for (const item of update.content) {
          if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            if (rec.type === 'diff' && typeof rec.path === 'string') {
              results.push({
                sessionId,
                kind: 'file_diff',
                filePath: rec.path,
                oldText: typeof rec.oldText === 'string' ? rec.oldText : undefined,
                newText: typeof rec.newText === 'string' ? rec.newText : undefined,
                timestamp: now,
              });
            }
          }
        }
      }

      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        results.push({
          sessionId,
          kind: 'tool_completed',
          toolCallId,
          status,
          output: update.rawOutput ?? update.content,
          timestamp: now,
        });
      }

      if (results.length > 0) {
        return results;
      }
      return [{ sessionId, kind: 'raw', updateType, data: update, timestamp: now }];
    }

    case 'available_commands_update': {
      const rawList = Array.isArray(update.availableCommands)
        ? update.availableCommands
        : Array.isArray(update.commands)
          ? update.commands
          : [];
      const commands: AcpSlashCommand[] = [];
      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const name = typeof rec.name === 'string' ? rec.name.trim() : '';
        if (!name) continue;
        const description =
          typeof rec.description === 'string' && rec.description.trim()
            ? rec.description.trim()
            : undefined;
        const inputObj =
          rec.input && typeof rec.input === 'object'
            ? (rec.input as Record<string, unknown>)
            : undefined;
        const inputHint =
          typeof inputObj?.hint === 'string' && inputObj.hint.trim()
            ? inputObj.hint.trim()
            : typeof rec.inputHint === 'string' && rec.inputHint.trim()
              ? rec.inputHint.trim()
              : undefined;
        commands.push({
          name,
          ...(description ? { description } : {}),
          ...(inputHint ? { inputHint } : {}),
          source: 'acp',
        });
      }
      return [{ sessionId, kind: 'commands_updated', commands, timestamp: now }];
    }

    case 'usage_update': {
      const rawUsed = update.used ?? update.usedTokens;
      const rawSize = update.size ?? update.contextWindow ?? update.limit;
      const size =
        typeof rawSize === 'number' && Number.isFinite(rawSize) ? Math.floor(rawSize) : 0;
      if (size <= 0) {
        return [];
      }
      const used =
        typeof rawUsed === 'number' && Number.isFinite(rawUsed)
          ? Math.max(0, Math.floor(rawUsed))
          : 0;
      return [{ sessionId, kind: 'usage_updated', used, size, timestamp: now }];
    }

    case 'config_option_update': {
      const configOptions = Array.isArray(update.configOptions) ? update.configOptions : [];
      return [{ sessionId, kind: 'config_updated', configOptions, timestamp: now }];
    }

    default:
      return [{ sessionId, kind: 'raw', updateType, data: update, timestamp: now }];
  }
}

export function parsePermissionRequest(
  requestId: string | number,
  params: Record<string, unknown>,
): AcpPermissionRequest {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : 'unknown';
  const toolCall =
    params.toolCall && typeof params.toolCall === 'object'
      ? (params.toolCall as Record<string, unknown>)
      : {};
  const title =
    typeof toolCall.title === 'string'
      ? toolCall.title
      : typeof params.title === 'string'
        ? params.title
        : 'Permission requested';
  const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined;
  const toolKind = typeof toolCall.kind === 'string' ? toolCall.kind : undefined;
  const rawInput = toolCall.rawInput ?? params.rawInput;

  const rawOptions = Array.isArray(params.options) ? params.options : [];
  const options: AcpPermissionOption[] = rawOptions
    .filter((o): o is Record<string, unknown> => o !== null && typeof o === 'object')
    .map((o, idx) => ({
      optionId: typeof o.optionId === 'string' ? o.optionId : `option-${idx}`,
      name: typeof o.name === 'string' ? o.name : `Option ${idx + 1}`,
      kind: typeof o.kind === 'string' ? o.kind : undefined,
    }));

  return {
    requestId,
    sessionId,
    title,
    toolCallId,
    toolKind,
    options,
    rawInput,
  };
}
