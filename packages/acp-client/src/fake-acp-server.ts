export interface FakeAcpServerOptions {
  emitDirtyLines?: boolean;
  fragmentByteSize?: number;
  coalesceUpdates?: boolean;
  requirePermission?: boolean;
  delayPromptMs?: number;
  spawnGrandchildCwd?: string;
  grandchildPidFile?: string;
  configOptions?: unknown[];
  recordConfigChangesFile?: string;
  availableCommands?: Array<{
    name: string;
    description?: string;
    input?: { hint?: string };
  }>;
  emitConfigOptionUpdate?: boolean;
  usageUpdate?: {
    used?: number;
    usedTokens?: number;
    size?: number;
    contextWindow?: number;
    limit?: number;
  };
  thoughtChunks?: string[];
  messageChunks?: string[];
  messageChunkCount?: number;
  messageChunkPrefix?: string;
  streamBeforeDelayChunks?: string[];
  toolCalls?: Array<{
    toolCallId: string;
    title: string;
    kind?: string;
    rawInput?: unknown;
    status?: 'completed' | 'failed' | 'cancelled';
    rawOutput?: unknown;
    diff?: { path: string; oldText?: string; newText?: string };
  }>;
}

export interface FakeAcpSpawnConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const FAKE_ACP_SERVER_SCRIPT = String.raw`
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const cfg = JSON.parse(process.env.FAKE_ACP_CONFIG || '{}');
let inputBuf = '';
let sessionCounter = 0;
let permReqId = 1000;
const pendingPerms = new Map();
const activePrompts = new Map();
const sessionConfigs = new Map();

const defaultConfigOptions = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-4-neon',
    options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'Flagship reasoning' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon', description: 'Balanced reasoning' },
      { value: 'gemini-helium', name: 'Gemini Helium', description: 'Fast coding' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5', description: 'High credit pool' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thought Level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'XHigh' },
    ],
  },
];

function cloneConfigOptions() {
  const src = Array.isArray(cfg.configOptions) ? cfg.configOptions : defaultConfigOptions;
  return JSON.parse(JSON.stringify(src));
}

function recordConfigChange(entry) {
  if (!cfg.recordConfigChangesFile) return;
  try {
    fs.appendFileSync(cfg.recordConfigChangesFile, JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // ignore
  }
}

function writeRaw(str) {
  const bytes = Buffer.from(str, 'utf8');
  const step = Number(cfg.fragmentByteSize) || 0;
  if (step > 0 && step < bytes.length) {
    for (let i = 0; i < bytes.length; i += step) {
      process.stdout.write(bytes.subarray(i, i + step));
    }
  } else {
    process.stdout.write(bytes);
  }
}

function sendLines(lines) {
  if (cfg.coalesceUpdates) {
    writeRaw(lines.join('\n') + '\n');
  } else {
    for (const line of lines) {
      writeRaw(line + '\n');
    }
  }
}

function sendJson(obj) {
  sendLines([JSON.stringify(obj)]);
}

if (cfg.emitDirtyLines) {
  writeRaw('DIAGNOSTIC: Fake ACP Server starting...\n');
}

process.stdin.on('data', (chunk) => {
  inputBuf += chunk.toString('utf8');
  let idx;
  while ((idx = inputBuf.indexOf('\n')) !== -1) {
    const line = inputBuf.slice(0, idx).replace(/\r$/, '').trim();
    inputBuf = inputBuf.slice(idx + 1);
    if (!line) continue;
    try {
      handleMessage(JSON.parse(line));
    } catch {
      // ignore
    }
  }
});

function handleMessage(msg) {
  // Response to server-initiated request (permission)
  if (!msg.method && msg.id !== undefined) {
    const cb = pendingPerms.get(msg.id);
    if (cb) {
      pendingPerms.delete(msg.id);
      cb(msg.result);
    }
    return;
  }

  if (msg.method === 'initialize') {
    if (cfg.emitDirtyLines) {
      writeRaw('non-json log line before initialize response\n');
    }
    sendJson({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Fake ACP Server', version: '0.1.0-test' },
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    sessionCounter += 1;
    const sessionId = 'fake-session-' + sessionCounter;
    const configOptions = cloneConfigOptions();
    sessionConfigs.set(sessionId, configOptions);
    sendJson({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId, configOptions },
    });
    if (Array.isArray(cfg.availableCommands)) {
      sendJson({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: cfg.availableCommands,
          },
        },
      });
    }
    if (cfg.emitConfigOptionUpdate) {
      sendJson({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions,
          },
        },
      });
    }
    return;
  }

  if (msg.method === 'session/set_config_option') {
    const sessionId = msg.params && msg.params.sessionId;
    const configId = msg.params && msg.params.configId;
    const value = msg.params && msg.params.value;
    const configOptions = sessionConfigs.get(sessionId) || cloneConfigOptions();
    for (const opt of configOptions) {
      if (opt && opt.id === configId) {
        opt.currentValue = value;
      }
    }
    sessionConfigs.set(sessionId, configOptions);
    recordConfigChange({
      method: 'session/set_config_option',
      sessionId,
      configId,
      value,
      argv: process.argv.slice(2),
    });
    sendJson({
      jsonrpc: '2.0',
      id: msg.id,
      result: { ok: true, configId, value, configOptions },
    });
    return;
  }

  if (msg.method === 'session/set_model') {
    const sessionId = msg.params && msg.params.sessionId;
    const modelId = msg.params && msg.params.modelId;
    const configOptions = sessionConfigs.get(sessionId) || cloneConfigOptions();
    for (const opt of configOptions) {
      if (opt && opt.id === 'model') {
        opt.currentValue = modelId;
      }
    }
    sessionConfigs.set(sessionId, configOptions);
    recordConfigChange({
      method: 'session/set_model',
      sessionId,
      modelId,
      argv: process.argv.slice(2),
    });
    sendJson({
      jsonrpc: '2.0',
      id: msg.id,
      result: { ok: true, modelId },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    const sessionId = msg.params && msg.params.sessionId;
    const cancelFn = activePrompts.get(sessionId);
    if (cancelFn) {
      cancelFn();
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const promptBlocks = Array.isArray(msg.params.prompt) ? msg.params.prompt : [];
    const promptText = promptBlocks.map((b) => b.text || '').join('');

    if (cfg.spawnGrandchildCwd && cfg.grandchildPidFile) {
      const grandchild = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 10000);'],
        { cwd: cfg.spawnGrandchildCwd, stdio: 'ignore', windowsHide: true },
      );
      fs.writeFileSync(cfg.grandchildPidFile, String(grandchild.pid), 'utf8');
      sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (cfg.requirePermission) {
      const reqId = permReqId++;
      pendingPerms.set(reqId, (permResult) => {
        const granted =
          permResult && permResult.outcome && permResult.outcome.outcome === 'selected';
        sendJson({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: granted ? 'PERMISSION_GRANTED' : 'PERMISSION_DENIED' },
            },
          },
        });
        sendJson({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        });
      });

      sendJson({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: {
            toolCallId: 'tc-perm-1',
            title: 'Run shell command',
            kind: 'execute',
            rawInput: { command: 'git push' },
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    const buildPromptUpdateLines = (stopReason) => {
      const lines = [];
      if (cfg.emitDirtyLines) {
        lines.push('WARN: interleaved stdout diagnostic line');
      }
      if (cfg.emitConfigOptionUpdate) {
        lines.push(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: sessionConfigs.get(sessionId) || cloneConfigOptions(),
              },
            },
          }),
        );
      }
      if (Array.isArray(cfg.availableCommands)) {
        lines.push(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: cfg.availableCommands,
              },
            },
          }),
        );
      }

      const thoughtList = Array.isArray(cfg.thoughtChunks)
        ? cfg.thoughtChunks
        : ['Analyzing task...'];
      for (const thought of thoughtList) {
        lines.push(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: thought },
              },
            },
          }),
        );
      }

      const toolList = Array.isArray(cfg.toolCalls)
        ? cfg.toolCalls
        : [
            {
              toolCallId: 'tc-1',
              title: 'Read file',
              kind: 'read',
              status: 'completed',
              diff: { path: 'src/index.ts', oldText: '', newText: 'export {};' },
            },
          ];
      for (const tc of toolList) {
        lines.push(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: tc.toolCallId,
                title: tc.title,
                kind: tc.kind,
                ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
              },
            },
          }),
        );
        lines.push(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: tc.toolCallId,
                status: tc.status || 'completed',
                ...(tc.rawOutput !== undefined ? { rawOutput: tc.rawOutput } : {}),
                ...(tc.diff
                  ? {
                      content: [
                        {
                          type: 'diff',
                          path: tc.diff.path,
                          oldText: tc.diff.oldText,
                          newText: tc.diff.newText,
                        },
                      ],
                    }
                  : {}),
              },
            },
          }),
        );
      }

      if (cfg.usageUpdate && typeof cfg.usageUpdate === 'object') {
        lines.push(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'usage_update',
                ...cfg.usageUpdate,
              },
            },
          }),
        );
      }

      if (Number(cfg.messageChunkCount) > 0) {
        const count = Number(cfg.messageChunkCount);
        const prefix = typeof cfg.messageChunkPrefix === 'string' ? cfg.messageChunkPrefix : 'chunk-';
        for (let i = 1; i <= count; i++) {
          lines.push(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: prefix + i + ';' },
                },
              },
            }),
          );
        }
      } else if (Array.isArray(cfg.messageChunks)) {
        for (const chunk of cfg.messageChunks) {
          lines.push(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: chunk },
                },
              },
            }),
          );
        }
      } else {
        lines.push(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Done: ' + promptText },
              },
            },
          }),
        );
      }

      lines.push(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason },
        }),
      );
      return lines;
    };

    const finish = (stopReason) => {
      activePrompts.delete(sessionId);
      sendLines(buildPromptUpdateLines(stopReason));
    };

    const delayMs = Number(cfg.delayPromptMs) || 0;
    if (delayMs > 0) {
      const hasPreStream = Array.isArray(cfg.streamBeforeDelayChunks) && cfg.streamBeforeDelayChunks.length > 0;
      if (hasPreStream) {
        const preLines = cfg.streamBeforeDelayChunks.map((chunk) =>
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: chunk },
              },
            },
          }),
        );
        sendLines(preLines);
      }
      const timer = setTimeout(() => finish('end_turn'), delayMs);
      activePrompts.set(sessionId, () => {
        clearTimeout(timer);
        if (hasPreStream) {
          activePrompts.delete(sessionId);
          sendJson({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'cancelled' },
          });
        } else {
          finish('cancelled');
        }
      });
    } else {
      finish('end_turn');
    }
  }
}
`;

export class FakeAcpServer {
  static createSpawnConfig(options: FakeAcpServerOptions = {}): FakeAcpSpawnConfig {
    return {
      command: process.execPath,
      args: ['-e', FAKE_ACP_SERVER_SCRIPT],
      env: {
        FAKE_ACP_CONFIG: JSON.stringify(options),
      },
    };
  }
}
