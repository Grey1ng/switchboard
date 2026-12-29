import { StringDecoder } from 'node:string_decoder';

export type JsonMessageHandler = (message: Record<string, unknown>) => void;
export type DiagnosticLineHandler = (line: string) => void;

/**
 * Fault-tolerant NDJSON parser for ACP stdio streams.
 * Safely handles arbitrary byte fragmentation (including multi-byte UTF-8),
 * coalesced multi-line packets, CRLF endings, and interleaved non-JSON diagnostic lines.
 */
export class NdjsonStreamParser {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';

  constructor(
    private readonly onMessage: JsonMessageHandler,
    private readonly onDiagnosticLine?: DiagnosticLineHandler,
  ) {}

  push(chunk: Buffer | Uint8Array | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.buffer += text;
    this.drainCompleteLines();
  }

  flush(): void {
    this.buffer += this.decoder.end();
    this.drainCompleteLines();
    const tail = this.buffer.trim();
    this.buffer = '';
    if (tail.length > 0) {
      this.handleLine(tail);
    }
  }

  private drainCompleteLines(): void {
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      const trimmed = rawLine.replace(/\r$/, '').trim();
      if (trimmed.length > 0) {
        this.handleLine(trimmed);
      }
      newlineIndex = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    if (!line.startsWith('{')) {
      this.onDiagnosticLine?.(line);
      return;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.onMessage(parsed as Record<string, unknown>);
      } else {
        this.onDiagnosticLine?.(line);
      }
    } catch {
      this.onDiagnosticLine?.(line);
    }
  }
}
