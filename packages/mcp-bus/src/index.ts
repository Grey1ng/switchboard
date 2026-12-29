import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export * from './token-registry.js';
export * from './memory-store.js';
export * from './collab-bus.js';
export * from './stdio-bridge.js';

/**
 * Resolves the standalone `switchboard-mcp-bridge` script for injection into stdio-only
 * ACP agents (e.g. Doubao CLI) or external client MCP settings (e.g. TRAE Desktop).
 */
export function resolveStdioBridgeScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'stdio-bridge.js'),
    path.resolve(here, '../dist/stdio-bridge.js'),
    path.join(here, 'stdio-bridge.ts'),
    path.resolve(here, '../src/stdio-bridge.ts'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}
