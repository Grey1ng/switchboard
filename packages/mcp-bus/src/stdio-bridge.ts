import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export interface RunStdioMcpBridgeOptions {
  url?: string;
  token?: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
}

interface JsonRpcEnvelope {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

function writeLine(stream: NodeJS.WritableStream, payload: unknown): void {
  stream.write(`${JSON.stringify(payload)}\n`);
}

function writeInternalError(
  stream: NodeJS.WritableStream,
  id: string | number | null,
  message: string,
): void {
  writeLine(stream, {
    jsonrpc: '2.0',
    id,
    error: { code: -32603, message },
  });
}

/**
 * Zero-dependency stdio JSON-RPC 2.0 <-> Streamable HTTP `/mcp` bridge.
 * Token is read strictly from `SWITCHBOARD_MCP_TOKEN` (or explicit test override),
 * never from command-line arguments. Raw tokens are never logged or echoed.
 */
export async function runStdioMcpBridge(
  options: RunStdioMcpBridgeOptions = {},
): Promise<void> {
  const url = options.url ?? process.env.SWITCHBOARD_MCP_URL;
  const token = options.token ?? process.env.SWITCHBOARD_MCP_TOKEN;
  if (!url) {
    throw new Error('switchboard-mcp-bridge missing MCP URL (set SWITCHBOARD_MCP_URL or --url)');
  }
  if (!token) {
    throw new Error('switchboard-mcp-bridge missing SWITCHBOARD_MCP_TOKEN environment variable');
  }

  const input = options.stdin ?? process.stdin;
  const output = options.stdout ?? process.stdout;
  const doFetch = options.fetchImpl ?? fetch;
  let sessionId: string | undefined;

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const line = String(rawLine).trim();
      if (!line) continue;

      let msg: JsonRpcEnvelope;
      try {
        msg = JSON.parse(line) as JsonRpcEnvelope;
      } catch {
        writeInternalError(output, null, 'Invalid JSON-RPC message');
        continue;
      }

      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        writeInternalError(output, null, 'Invalid JSON-RPC message object');
        continue;
      }

      const hasId = msg.id !== undefined && msg.id !== null;
      const id = hasId ? (msg.id as string | number) : null;

      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        };
        if (sessionId) headers['Mcp-Session-Id'] = sessionId;

        const res = await doFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(msg),
        });

        const nextSessionId = res.headers.get('mcp-session-id');
        if (nextSessionId) sessionId = nextSessionId;

        if (res.status === 202) {
          continue;
        }

        const text = await res.text();
        const trimmed = text.trim();
        let parsedBody: unknown = null;
        if (trimmed) {
          try {
            parsedBody = JSON.parse(trimmed);
          } catch {
            parsedBody = null;
          }
        }

        if (res.status >= 200 && res.status < 300) {
          if (parsedBody !== null) {
            if (Array.isArray(parsedBody) && parsedBody.length === 0) continue;
            writeLine(output, parsedBody);
          } else if (hasId) {
            writeInternalError(output, id, `Invalid MCP HTTP response (status ${res.status})`);
          }
          continue;
        }

        if (
          parsedBody &&
          typeof parsedBody === 'object' &&
          ('error' in parsedBody || 'jsonrpc' in parsedBody)
        ) {
          writeLine(output, parsedBody);
        } else {
          writeInternalError(output, id, `MCP HTTP bridge error (status ${res.status})`);
        }
      } catch (err) {
        writeInternalError(
          output,
          id,
          `MCP bridge network error: ${err instanceof Error ? err.message : 'request failed'}`,
        );
      }
    }
  } finally {
    rl.close();
  }
}

function isDirectCliExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url) && fs.existsSync(entry);
  } catch {
    return false;
  }
}

if (isDirectCliExecution()) {
  const args = process.argv.slice(2);
  const urlIdx = args.indexOf('--url');
  const cliUrl = urlIdx >= 0 ? args[urlIdx + 1] : undefined;
  runStdioMcpBridge({ ...(cliUrl ? { url: cliUrl } : {}) }).then(
    () => {
      process.exit(0);
    },
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`switchboard-mcp-bridge failed: ${msg}\n`);
      process.exit(1);
    },
  );
}
