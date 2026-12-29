import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSwitchboardServer,
  type SwitchboardServerInstance,
  type SwitchboardServerOptions,
} from './server/index.js';

export interface StartCliServerOptions extends SwitchboardServerOptions {
  webOrigin?: string;
  emitReadyJson?: boolean;
  logger?: (line: string) => void;
}

export interface StartedCliServer {
  server: SwitchboardServerInstance;
  requestedPort: number;
  boundPort: number;
  quickConnectUrl: string;
}

export function formatQuickConnectUrl(
  baseUrl: string,
  token: string,
  webOrigin = 'http://localhost:5173',
): string {
  const cleanOrigin = webOrigin.replace(/\/+$/u, '');
  return `${cleanOrigin}/?serverUrl=${baseUrl}&token=${token}`;
}

export async function startCliServer(
  options: StartCliServerOptions = {},
): Promise<StartedCliServer> {
  const requestedPort =
    options.port !== undefined
      ? options.port
      : process.env.SWITCHBOARD_PORT
        ? Number(process.env.SWITCHBOARD_PORT)
        : 4310;
  const dbPath = options.dbPath ?? (process.env.SWITCHBOARD_DB_PATH || undefined);
  const webDistDir = options.webDistDir ?? (process.env.SWITCHBOARD_WEB_DIR || undefined);
  const emitReadyJson = options.emitReadyJson ?? process.env.SWITCHBOARD_READY_JSON === '1';
  const webOrigin = options.webOrigin ?? process.env.SWITCHBOARD_WEB_ORIGIN ?? 'http://localhost:5173';
  const log = options.logger ?? ((line: string) => console.log(line));

  const server = await createSwitchboardServer({
    ...options,
    port: requestedPort,
    dbPath,
    ...(webDistDir ? { webDistDir } : {}),
    portAutoIncrement: options.portAutoIncrement ?? true,
  });

  const quickConnectUrl = formatQuickConnectUrl(server.baseUrl, server.token, webOrigin);

  if (requestedPort !== 0 && server.port !== requestedPort) {
    log(`Port ${requestedPort} is in use; switched automatically to ${server.port}`);
  }
  log(`Switchboard server listening on ${server.baseUrl}`);
  log(`WebSocket endpoint: ${server.wsUrl}`);
  log(`Access token: ${server.token}`);
  log(`Quick connect URL: ${quickConnectUrl}`);
  if (emitReadyJson) {
    log(
      `SWITCHBOARD_READY:${JSON.stringify({
        baseUrl: server.baseUrl,
        wsUrl: server.wsUrl,
        port: server.port,
        token: server.token,
      })}`,
    );
  }

  return {
    server,
    requestedPort,
    boundPort: server.port,
    quickConnectUrl,
  };
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(entry).toLowerCase();
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const { server } = await startCliServer();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  if (process.env.SWITCHBOARD_EXIT_ON_STDIN_EOF === '1') {
    process.stdin.resume();
    process.stdin.once('end', () => void shutdown());
    process.stdin.once('close', () => void shutdown());
  }
}
