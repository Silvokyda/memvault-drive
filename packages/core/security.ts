export const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
export const HARD_MAX_BYTES = 100 * 1024 * 1024;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class DriveError extends Error {
  readonly code: 'invalid' | 'not_found' | 'quota' | 'pending' | 'transfer' | 'forbidden';
  constructor(code: DriveError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

export function positiveBytes(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new DriveError('invalid', `Size must be between 1 and ${max} bytes.`);
  }
  return value;
}

export function artifactName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\x00-\x1f\x7f/\\]/.test(value) || ['.', '..'].includes(value.trim())) {
    throw new DriveError('invalid', 'Provide a plain filename of at most 200 characters.');
  }
  try { encodeURIComponent(value); } catch { throw new DriveError('invalid', 'Filename contains invalid Unicode.'); }
  return value.trim();
}

export function mimeType(value: unknown): string {
  if (typeof value !== 'string' || value.length > 120 || !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(value)) {
    throw new DriveError('invalid', 'Provide a valid MIME type without parameters.');
  }
  return value.toLowerCase();
}

export function parseAllowedHosts(raw: string): Set<string> {
  const hosts = raw.split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  for (const host of hosts) {
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(host) || /(?:^|\.)(localhost|local|internal|test|invalid|example|onion)$/.test(host)) {
      throw new Error('Source allowlist requires exact public DNS hostnames.');
    }
    // URL parsing normalizes alternate IPv4 representations.
    if (new URL(`https://${host}`).hostname !== host) throw new Error('Invalid source hostname.');
  }
  return new Set(hosts);
}

export function authorizedSource(input: unknown, allowedHosts: ReadonlySet<string>): string {
  if (typeof input !== 'string' || input.length > 8192 || /[\x00-\x20\x7f\\]/.test(input)) {
    throw new DriveError('invalid', 'Invalid source URL.');
  }
  let url: URL;
  try { url = new URL(input); } catch { throw new DriveError('invalid', 'Invalid source URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || !allowedHosts.has(url.hostname)) {
    throw new DriveError('forbidden', 'Source host is not authorized.');
  }
  return url.href;
}

export function artifactKey(id: string): string {
  if (!UUID.test(id)) throw new DriveError('invalid', 'Invalid artifact ID.');
  return `artifacts/${id}`;
}

export function downloadDisposition(name: string): string {
  return `attachment; filename="artifact"; filename*=UTF-8''${encodeURIComponent(artifactName(name)).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}
