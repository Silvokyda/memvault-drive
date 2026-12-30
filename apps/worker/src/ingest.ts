import { DEFAULT_MAX_BYTES, HARD_MAX_BYTES, UUID, authorizedSource, mimeType, parseAllowedHosts, positiveBytes } from '../../../packages/core/security.ts';

export type TransferEnv = { TRANSFER_SECRET: string; SOURCE_ALLOWED_HOSTS: string; MAX_ARTIFACT_BYTES?: string };
type Storage = { put(key: string, stream: ReadableStream<Uint8Array>, mime: string): Promise<boolean> };
type LengthStream = { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
type Dependencies = { fetch: typeof fetch; storage: Storage; fixedLength(length: number): LengthStream };

// Constant-time comparison over digests; no Node dependency in the Worker.
async function secretMatches(actual: string, expected: string) {
  if (expected.length < 32 || actual.length > 4096) return false;
  const [a, b] = await Promise.all([actual, `Bearer ${expected}`].map(s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
  const aa = new Uint8Array(a), bb = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < aa.length; i++) difference |= aa[i] ^ bb[i];
  return difference === 0;
}

const response = (code: number, error?: string) => new Response(JSON.stringify(error ? { error } : { ok: true }), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function boundedJson(request: Request): Promise<Record<string, unknown>> {
  if (!request.body || request.headers.get('content-type')?.split(';')[0] !== 'application/json') throw new Error('Invalid request');
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 16_384) throw new Error('Request too large');
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const body: unknown = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid request');
    return body as Record<string, unknown>;
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

export async function handleIngest(request: Request, env: TransferEnv, deps: Dependencies): Promise<Response> {
  if (new URL(request.url).pathname !== '/ingest' || request.method !== 'POST') return response(404, 'Not found');
  if (!await secretMatches(request.headers.get('authorization') ?? '', env.TRANSFER_SECRET ?? '')) return response(401, 'Unauthorized');
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 55_000);
  try {
    const input = await boundedJson(request);
    const hardLimit = positiveBytes(Number(env.MAX_ARTIFACT_BYTES ?? DEFAULT_MAX_BYTES), HARD_MAX_BYTES);
    const maxBytes = positiveBytes(input.maxBytes, hardLimit);
    if (typeof input.key !== 'string' || !input.key.startsWith('artifacts/') || !UUID.test(input.key.slice(10))) return response(400, 'Invalid destination');
    const mime = mimeType(input.mime);
    const sourceUrl = authorizedSource(input.sourceUrl, parseAllowedHosts(env.SOURCE_ALLOWED_HOSTS ?? ''));
    const upstream = await deps.fetch(sourceUrl, { method: 'GET', redirect: 'manual', headers: { 'accept-encoding': 'identity' }, signal: timeout.signal });
    const lengthHeader = upstream.headers.get('content-length');
    const encoding = upstream.headers.get('content-encoding');
    if (upstream.status !== 200 || !upstream.body || !lengthHeader || !/^[1-9][0-9]*$/.test(lengthHeader) || (encoding && encoding.toLowerCase() !== 'identity')) {
      await upstream.body?.cancel();
      return response(422, 'Source must return an unencoded 200 response with known length');
    }
    let length: number;
    try { length = positiveBytes(Number(lengthHeader), maxBytes); }
    catch { await upstream.body.cancel(); return response(413, 'Source exceeds size limit'); }
    const stream = deps.fixedLength(length);
    const piping = upstream.body.pipeTo(stream.writable, { signal: timeout.signal });
    const writing = deps.storage.put(input.key, stream.readable, mime);
    const [, created] = await Promise.all([piping, writing.then(async ok => { if (!ok) { timeout.abort(); throw new Error('Destination already exists'); } return ok; })]);
    if (!created) return response(409, 'Object already exists');
    return response(201);
  } catch {
    timeout.abort();
    return response(422, 'Transfer rejected or incomplete');
  } finally { clearTimeout(timer); }
}
