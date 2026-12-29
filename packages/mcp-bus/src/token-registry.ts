import crypto from 'node:crypto';
import type { AgentRole } from '@switchboard/contracts';

export interface McpTokenClaims {
  projectId: string;
  runId: string;
  taskId?: string;
  role: AgentRole;
}

interface TokenEntry {
  claims: McpTokenClaims;
  digest: Buffer;
  revoked: boolean;
}

/**
 * In-memory session-scoped MCP token registry.
 * Raw tokens are never persisted to SQLite/disk or written to logs.
 */
export class McpTokenRegistry {
  private readonly entries = new Map<string, TokenEntry>();

  issue(input: McpTokenClaims): string {
    const token = crypto.randomBytes(32).toString('base64url');
    const digest = crypto.createHash('sha256').update(token, 'utf8').digest();
    this.entries.set(digest.toString('hex'), {
      claims: {
        projectId: input.projectId,
        runId: input.runId,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        role: input.role,
      },
      digest,
      revoked: false,
    });
    return token;
  }

  verify(token: string | undefined | null): McpTokenClaims | null {
    if (!token || typeof token !== 'string') {
      return null;
    }
    const digest = crypto.createHash('sha256').update(token, 'utf8').digest();
    const entry = this.entries.get(digest.toString('hex'));
    if (!entry || entry.revoked) {
      return null;
    }
    if (
      entry.digest.length !== digest.length ||
      !crypto.timingSafeEqual(entry.digest, digest)
    ) {
      return null;
    }
    return { ...entry.claims };
  }

  revoke(token: string): boolean {
    if (!token || typeof token !== 'string') {
      return false;
    }
    const digest = crypto.createHash('sha256').update(token, 'utf8').digest();
    const entry = this.entries.get(digest.toString('hex'));
    if (!entry || entry.revoked) {
      return false;
    }
    if (!crypto.timingSafeEqual(entry.digest, digest)) {
      return false;
    }
    entry.revoked = true;
    this.entries.delete(digest.toString('hex'));
    return true;
  }

  clear(): void {
    this.entries.clear();
  }
}
