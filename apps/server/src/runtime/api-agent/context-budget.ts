import type { ModelMessage } from 'ai';

export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 24_000;

export function truncateToolOutput(
  text: string,
  maxChars: number = DEFAULT_TOOL_OUTPUT_MAX_CHARS,
): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const headBudget = Math.max(1, Math.floor(maxChars * 0.6));
  const tailBudget = Math.max(1, maxChars - headBudget - 64);
  const omitted = Math.max(0, text.length - headBudget - tailBudget);
  const marker = `\n... [输出已截断，省略 ${omitted} 字符] ...\n`;
  if (headBudget + tailBudget + marker.length >= text.length) {
    return text;
  }
  return `${text.slice(0, headBudget)}${marker}${text.slice(text.length - tailBudget)}`;
}

function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

export function estimateMessageChars(message: ModelMessage): number {
  const content = message.content;
  if (typeof content === 'string') return content.length + 16;
  if (!Array.isArray(content)) return safeStringify(content).length + 16;
  let total = 16;
  for (const part of content) {
    if (!part || typeof part !== 'object') {
      total += String(part).length;
      continue;
    }
    const rec = part as Record<string, unknown>;
    if (typeof rec.text === 'string') {
      total += rec.text.length;
    } else if ('output' in rec) {
      total += safeStringify(rec.output).length + 24;
    } else if ('input' in rec) {
      total += safeStringify(rec.input).length + 24;
    } else {
      total += safeStringify(rec).length;
    }
  }
  return total;
}

export function estimateMessagesChars(messages: readonly ModelMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageChars(msg);
  }
  return total;
}

function compressToolMessage(message: ModelMessage, maxOutputChars = 600): ModelMessage {
  if (message.role !== 'tool' || !Array.isArray(message.content)) {
    return message;
  }
  let changed = false;
  const nextContent = message.content.map((part) => {
    if (!part || typeof part !== 'object') return part;
    const rec = part as Record<string, unknown>;
    if (rec.type !== 'tool-result') return part;
    const rawOut = rec.output as Record<string, unknown> | string | undefined;
    if (rawOut && typeof rawOut === 'object' && 'value' in rawOut) {
      const serialized = safeStringify(rawOut.value);
      if (serialized.length <= maxOutputChars) return part;
      changed = true;
      return {
        ...rec,
        output: {
          type: 'text',
          value: `[历史工具输出已压缩，原长 ${serialized.length} 字符] ${truncateToolOutput(serialized, maxOutputChars)}`,
        },
      };
    }
    const serialized = safeStringify(rawOut);
    if (serialized.length <= maxOutputChars) return part;
    changed = true;
    return {
      ...rec,
      output: `[历史工具输出已压缩，原长 ${serialized.length} 字符] ${truncateToolOutput(serialized, maxOutputChars)}`,
    };
  });
  return changed ? ({ ...message, content: nextContent } as ModelMessage) : message;
}

/**
 * Groups messages into atomic blocks so assistant tool-calls and their tool results
 * are never split apart during history pruning.
 */
function groupIntoAtomicBlocks(messages: readonly ModelMessage[]): ModelMessage[][] {
  const blocks: ModelMessage[][] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role === 'tool' && blocks.length > 0) {
      blocks[blocks.length - 1]!.push(msg);
    } else {
      blocks.push([msg]);
    }
  }
  return blocks;
}

/**
 * Keeps conversation history within 80% of `maxEstimatedChars`:
 * 1) Compresses bulky tool outputs in older messages;
 * 2) Drops oldest non-initial atomic turn blocks while preserving the first user message
 *    and keeping assistant/tool pairings intact.
 */
export function pruneMessagesToBudget(
  messages: readonly ModelMessage[],
  maxEstimatedChars: number,
): ModelMessage[] {
  if (messages.length === 0 || maxEstimatedChars <= 0) {
    return [...messages];
  }
  const threshold = Math.max(256, Math.floor(maxEstimatedChars * 0.8));
  if (estimateMessagesChars(messages) <= threshold) {
    return [...messages];
  }

  // Phase 1: compress older tool-result outputs (keep the last 2 messages verbatim)
  const protectFrom = Math.max(0, messages.length - 2);
  let working: ModelMessage[] = messages.map((msg, idx) =>
    idx < protectFrom ? compressToolMessage(msg) : msg,
  );
  if (estimateMessagesChars(working) <= threshold) {
    return working;
  }

  // Phase 2: drop oldest non-initial atomic blocks until within threshold
  const blocks = groupIntoAtomicBlocks(working);
  if (blocks.length <= 2) {
    return working;
  }

  const keepFirst = blocks[0]!;
  const tailBlocks = blocks.slice(1);
  while (tailBlocks.length > 1) {
    const candidate = [...keepFirst, ...tailBlocks.flat()];
    if (estimateMessagesChars(candidate) <= threshold) {
      return candidate;
    }
    tailBlocks.shift();
  }

  working = [...keepFirst, ...tailBlocks.flat()];
  return working;
}
