import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type SecretStorageKind = 'dpapi' | 'custom' | 'unavailable';

export interface SecretCipher {
  readonly cipherKind?: 'win-dpapi-current-user' | 'custom';
  encrypt(plaintext: string): Promise<string> | string;
  decrypt(ciphertext: string): Promise<string> | string;
}

export interface LocalSecretStoreOptions {
  filePath?: string;
  cipher?: SecretCipher;
}

interface CredentialsFileShape {
  version: 1;
  cipher: 'win-dpapi-current-user' | 'custom';
  entries: Record<string, string>;
  updatedAt: string;
}

const PROTECT_SCRIPT =
  'Add-Type -AssemblyName System.Security; ' +
  '$in = [Console]::In.ReadToEnd(); ' +
  '$b = [Text.Encoding]::UTF8.GetBytes($in); ' +
  '$e = [Security.Cryptography.ProtectedData]::Protect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
  '[Console]::Out.Write([Convert]::ToBase64String($e)); ' +
  '$in = $null; $b = $null; $e = $null;';

const UNPROTECT_SCRIPT =
  'Add-Type -AssemblyName System.Security; ' +
  '$in = [Console]::In.ReadToEnd(); ' +
  '$b = [Convert]::FromBase64String($in.Trim()); ' +
  '$d = [Security.Cryptography.ProtectedData]::Unprotect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
  '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($d)); ' +
  '$in = $null; $b = $null; $d = $null;';

export function resolveDefaultSecretFilePath(): string {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Switchboard', 'secrets', 'credentials.dpapi.json');
}

function runPowerShellStdin(script: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill failure
      }
      finish(new Error('Windows DPAPI 加解密超时'));
    }, 30_000);
    timer.unref?.();

    const finish = (err: Error | null, result = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
      if (err) reject(err);
      else resolve(result);
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    });
    child.on('error', (err) => {
      finish(new Error(`无法启动 Windows DPAPI 进程: ${err.message}`));
    });
    child.on('close', (code) => {
      const out = Buffer.concat(stdoutChunks).toString('utf8');
      const errText = Buffer.concat(stderrChunks).toString('utf8').trim();
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
      if (code !== 0) {
        finish(new Error(`Windows DPAPI 操作失败（退出码 ${code}）${errText ? `: ${errText.slice(0, 200)}` : ''}`));
        return;
      }
      finish(null, out);
    });

    try {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(input, 'utf8');
      input = '';
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export class WindowsDpapiSecretCipher implements SecretCipher {
  readonly cipherKind = 'win-dpapi-current-user' as const;

  async encrypt(plaintext: string): Promise<string> {
    try {
      return await runPowerShellStdin(PROTECT_SCRIPT, plaintext);
    } finally {
      plaintext = '';
    }
  }

  async decrypt(ciphertext: string): Promise<string> {
    return runPowerShellStdin(UNPROTECT_SCRIPT, ciphertext);
  }
}

export function createDefaultSecretCipher(): SecretCipher {
  if (process.platform === 'win32') {
    return new WindowsDpapiSecretCipher();
  }
  return {
    cipherKind: 'custom',
    encrypt: (value) => Buffer.from(value, 'utf8').toString('base64'),
    decrypt: (value) => Buffer.from(value, 'base64').toString('utf8'),
  };
}

export class LocalSecretStore {
  readonly filePath: string;
  private readonly cipher: SecretCipher;
  readonly storageKind: SecretStorageKind;
  updatedAt?: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: LocalSecretStoreOptions | string = {}) {
    const opts: LocalSecretStoreOptions =
      typeof options === 'string' ? { filePath: options } : options;
    this.filePath = opts.filePath ?? resolveDefaultSecretFilePath();
    this.cipher = opts.cipher ?? createDefaultSecretCipher();
    const kind =
      this.cipher.cipherKind ?? (opts.cipher ? 'custom' : 'win-dpapi-current-user');
    this.storageKind = kind === 'win-dpapi-current-user' ? 'dpapi' : 'custom';
  }

  private async readFileUnlocked(): Promise<CredentialsFileShape> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<CredentialsFileShape>;
      const entries: Record<string, string> = {};
      if (parsed.entries && typeof parsed.entries === 'object') {
        for (const [k, v] of Object.entries(parsed.entries)) {
          if (typeof v === 'string') entries[k] = v;
        }
      }
      const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '';
      this.updatedAt = updatedAt || this.updatedAt;
      return {
        version: 1,
        cipher: this.cipher.cipherKind ?? (this.storageKind === 'dpapi' ? 'win-dpapi-current-user' : 'custom'),
        entries,
        updatedAt,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return {
          version: 1,
          cipher: this.cipher.cipherKind ?? (this.storageKind === 'dpapi' ? 'win-dpapi-current-user' : 'custom'),
          entries: {},
          updatedAt: this.updatedAt ?? '',
        };
      }
      throw new Error('读取加密凭据文件失败（文件可能损坏）');
    }
  }

  private async writeFileUnlocked(data: CredentialsFileShape): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    const payload = JSON.stringify(data, null, 2);
    try {
      await fs.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmpPath, this.filePath);
      this.updatedAt = data.updatedAt;
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw new Error(`保存加密凭据失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.catch(() => undefined).then(fn);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  async setSecret(name: string, value: string): Promise<void> {
    if (!name.trim()) throw new Error('凭据名称不能为空');
    if (!value) throw new Error('凭据值不能为空');
    return this.withWriteLock(async () => {
      const data = await this.readFileUnlocked();
      data.entries[name] = await this.cipher.encrypt(value);
      data.updatedAt = new Date().toISOString();
      await this.writeFileUnlocked(data);
    });
  }

  async getSecret(name: string): Promise<string | undefined> {
    const data = await this.readFileUnlocked();
    const encrypted = data.entries[name];
    if (!encrypted) return undefined;
    try {
      return await this.cipher.decrypt(encrypted);
    } catch {
      throw new Error(`凭据 ${name} 解密失败（可能非当前 Windows 用户加密）`);
    }
  }

  async deleteSecret(name: string): Promise<boolean> {
    return this.withWriteLock(async () => {
      const data = await this.readFileUnlocked();
      const existed = Object.prototype.hasOwnProperty.call(data.entries, name);
      delete data.entries[name];
      data.updatedAt = new Date().toISOString();
      await this.writeFileUnlocked(data);
      return existed;
    });
  }

  async hasSecret(name: string): Promise<boolean> {
    const data = await this.readFileUnlocked();
    return Boolean(data.entries[name]);
  }

  async getMaskedHint(name: string): Promise<string | undefined> {
    const value = await this.getSecret(name);
    if (!value) return undefined;
    if (value.length <= 8) return '***';
    return `${value.slice(0, 4)}...${value.slice(-4)}`;
  }

  getStorageKind(): SecretStorageKind {
    return this.storageKind;
  }
}
