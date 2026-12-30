import { DEFAULT_MAX_BYTES, HARD_MAX_BYTES, parseAllowedHosts } from '../../../packages/core/security.ts';

function required(key: string): string {
  const value = process.env[key]?.trim();
  if (!value) throw new Error(`${key} is required`);
  return value;
}
function number(key: string, fallback: number, max: number): number {
  const value = Number(process.env[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${key}`);
  return value;
}
function https(key: string): string {
  const raw = required(key);
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) throw new Error(`Invalid HTTPS URL: ${key}`);
  return raw;
}
export function loadConfig() {
  const maxBytes = number('MAX_ARTIFACT_BYTES', DEFAULT_MAX_BYTES, HARD_MAX_BYTES);
  const allowedHosts = parseAllowedHosts(process.env.SOURCE_ALLOWED_HOSTS ?? '');
  const transfer = allowedHosts.size ? { url: https('TRANSFER_WORKER_URL'), secret: required('TRANSFER_SECRET') } : null;
  if (transfer && transfer.secret.length < 32) throw new Error('TRANSFER_SECRET must be at least 32 characters');
  const authMode = process.env.AUTH_MODE ?? 'oauth';
  const bindHost = process.env.BIND_HOST ?? '127.0.0.1';
  if (authMode !== 'dev' && authMode !== 'oauth') throw new Error('Invalid AUTH_MODE');
  if (authMode === 'dev' && bindHost !== '127.0.0.1' && bindHost !== '::1') throw new Error('Dev authentication requires loopback bind');
  const auth = authMode === 'oauth'
    ? { mode: 'oauth' as const, issuer: https('OAUTH_ISSUER'), jwks: https('OAUTH_JWKS_URL'), resource: https('MCP_RESOURCE_URL') }
    : { mode: 'dev' as const, tokens: JSON.parse(required('DEV_TOKENS_JSON')) as unknown };
  if (auth.mode === 'oauth' && new URL(auth.resource).pathname !== '/mcp') throw new Error('MCP_RESOURCE_URL must end in /mcp');
  const maxTotal = number('MAX_USER_BYTES', 10 * DEFAULT_MAX_BYTES, Number.MAX_SAFE_INTEGER);
  if (maxTotal < maxBytes) throw new Error('MAX_USER_BYTES must be >= MAX_ARTIFACT_BYTES');
  return {
    bindHost, port: number('PORT', 3000, 65535), auth, transfer,
    databaseUrl: required('DATABASE_URL'),
    r2: { accountId: required('R2_ACCOUNT_ID'), accessKeyId: required('R2_ACCESS_KEY_ID'), secretAccessKey: required('R2_SECRET_ACCESS_KEY'), bucket: required('R2_BUCKET'),
      uploadTtl: number('UPLOAD_TTL_SECONDS', 300, 900), downloadTtl: number('DOWNLOAD_TTL_SECONDS', 120, 600) },
    limits: { maxBytes, maxTotal, maxRecords: number('MAX_USER_ARTIFACTS', 100, 10000), allowedHosts },
  };
}
export type Config = ReturnType<typeof loadConfig>;
