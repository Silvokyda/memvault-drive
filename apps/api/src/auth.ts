import { createHash, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Config } from './config.ts';

export type Principal = { owner: string; scopes: Set<string> };
const hash = (token: string) => createHash('sha256').update(token).digest();
export class Auth {
  private readonly devTokens: Array<{ hash: Buffer; owner: string }> = [];
  private readonly jwks?: ReturnType<typeof createRemoteJWKSet>;
  constructor(readonly config: Config['auth']) {
    if (config.mode === 'oauth') {
      this.jwks = createRemoteJWKSet(new URL(config.jwks), { timeoutDuration: 5000 });
    } else {
      if (!config.tokens || typeof config.tokens !== 'object' || Array.isArray(config.tokens)) throw new Error('DEV_TOKENS_JSON must be a token-to-owner object');
      for (const [token, owner] of Object.entries(config.tokens)) {
        if (token.length < 32 || typeof owner !== 'string' || !owner.trim() || owner.length > 200) throw new Error('Invalid dev token or owner');
        this.devTokens.push({ hash: hash(token), owner });
      }
      if (!this.devTokens.length) throw new Error('At least one dev token is required');
    }
  }
  async authenticate(header?: string): Promise<Principal | null> {
    const token = header?.match(/^Bearer ([^\s,]+)$/i)?.[1];
    if (!token || token.length > 8192) return null;
    if (this.config.mode === 'dev') {
      const digest = hash(token);
      const match = this.devTokens.find(entry => timingSafeEqual(entry.hash, digest));
      return match ? { owner: `dev:${match.owner}`, scopes: new Set(['drive:read','drive:write']) } : null;
    }
    try {
      const { payload } = await jwtVerify(token, this.jwks!, { issuer: this.config.issuer, audience: this.config.resource, algorithms: ['RS256', 'ES256'], requiredClaims: ['sub', 'exp', 'iat'] });
      if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 200 || typeof payload.scope !== 'string') return null;
      // Issuer is fixed, but namespace subject to prevent collisions with local identities.
      return { owner: JSON.stringify([payload.iss, payload.sub]), scopes: new Set(payload.scope.split(/\s+/)) };
    } catch { return null; }
  }
  metadata() {
    if (this.config.mode !== 'oauth') return null;
    return { resource: this.config.resource, authorization_servers: [this.config.issuer], scopes_supported: ['drive:read', 'drive:write'], bearer_methods_supported: ['header'], resource_name: 'MemVault Drive' };
  }
  challenge() {
    if (this.config.mode !== 'oauth') return 'Bearer';
    return `Bearer resource_metadata="${new URL('/.well-known/oauth-protected-resource/mcp', this.config.resource)}", scope="drive:read drive:write"`;
  }
}
