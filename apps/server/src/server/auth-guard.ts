import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export interface AuthCheckResult {
  allowed: boolean;
  statusCode: 200 | 401 | 403;
  reason?: string;
}

export interface LocalAuthGuardOptions {
  token?: string;
  allowedOrigins?: string[];
}

export function generateAuthToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export class LocalAuthGuard {
  readonly token: string;
  private readonly allowedOrigins: Set<string>;

  constructor(options: LocalAuthGuardOptions = {}) {
    this.token = options.token ?? generateAuthToken();
    this.allowedOrigins = new Set(options.allowedOrigins ?? []);
  }

  addAllowedOrigin(origin: string): void {
    this.allowedOrigins.add(origin);
  }

  isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) {
      // Non-browser local clients (CLI/curl/tests) may omit Origin; token is still required.
      return true;
    }
    if (this.allowedOrigins.has(origin)) {
      return true;
    }
    try {
      const parsed = new URL(origin);
      const isLocalHost =
        parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
      const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
      return isHttp && isLocalHost && this.allowedOrigins.size === 0;
    } catch {
      return false;
    }
  }

  verifyToken(candidate: string | undefined): boolean {
    if (!candidate) {
      return false;
    }
    const expectedBuf = Buffer.from(this.token, 'utf8');
    const candidateBuf = Buffer.from(candidate, 'utf8');
    if (expectedBuf.length !== candidateBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuf, candidateBuf);
  }

  checkRequest(req: IncomingMessage, allowQueryToken = false): AuthCheckResult {
    const originHeader = req.headers.origin;
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (!this.isOriginAllowed(origin)) {
      return {
        allowed: false,
        statusCode: 403,
        reason: `Origin not allowed: ${String(origin)}`,
      };
    }

    const token = this.extractToken(req, allowQueryToken);
    if (!this.verifyToken(token)) {
      return {
        allowed: false,
        statusCode: 401,
        reason: 'Missing or invalid Switchboard access token',
      };
    }

    return { allowed: true, statusCode: 200 };
  }

  private extractToken(req: IncomingMessage, allowQueryToken: boolean): string | undefined {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return authHeader.slice('Bearer '.length).trim();
    }
    const customHeader = req.headers['x-switchboard-token'];
    if (typeof customHeader === 'string' && customHeader.length > 0) {
      return customHeader.trim();
    }
    if (allowQueryToken && req.url) {
      try {
        const parsed = new URL(req.url, 'http://127.0.0.1');
        return parsed.searchParams.get('token') ?? undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}
