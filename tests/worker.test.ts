import test from 'node:test';
import assert from 'node:assert/strict';
import { handleIngest } from '../apps/worker/src/ingest.ts';

const secret = 'test-only-secret-with-sufficient-length';
const env = { TRANSFER_SECRET: secret, SOURCE_ALLOWED_HOSTS: 'files.provider.com', MAX_ARTIFACT_BYTES: '10' };
const valid = { key: 'artifacts/00000000-0000-4000-8000-000000000000', sourceUrl: 'https://files.provider.com/a?token=test', mime: 'text/plain', maxBytes: 10 };
const request = (input: object = valid, auth = `Bearer ${secret}`) => new Request('https://worker.invalid/ingest', { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(input) });
const upstream = (body: string, length?: string, status = 200, encoding?: string) => new Response(body, { status, headers: { ...(length ? { 'content-length': length } : {}), ...(encoding ? { 'content-encoding': encoding } : {}) } });

function fixture(source: Response) {
  const saved = new Map<string, string>();
  let calls = 0;
  let options: RequestInit | undefined;
  const deps = {
    fetch: (async (_url: string, init?: RequestInit) => { calls++; options = init; return source; }) as typeof fetch,
    fixedLength(length: number) {
      let seen = 0;
      return new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { seen += chunk.byteLength; if (seen > length) throw new Error('Too many bytes'); controller.enqueue(chunk); }, flush() { if (seen !== length) throw new Error('Too few bytes'); } });
    },
    storage: { async put(key: string, stream: ReadableStream<Uint8Array>) { if (saved.has(key)) { await stream.cancel(); return false; } saved.set(key, await new Response(stream).text()); return true; } },
  };
  return { deps, saved, calls: () => calls, options: () => options };
}

test('worker requires internal auth and validates destination, host and size before fetch', async () => {
  const f = fixture(upstream('abc', '3'));
  assert.equal((await handleIngest(request(valid, 'Bearer wrong'), env, f.deps)).status, 401);
  for (const input of [{ ...valid, sourceUrl: 'https://169.254.169.254/a' }, { ...valid, key: '../a' }, { ...valid, maxBytes: 11 }]) assert.ok((await handleIngest(request(input), env, f.deps)).status >= 400);
  assert.equal(f.calls(), 0); assert.equal(f.saved.size, 0);
});

test('worker streams exact length to storage, strips credentials, disables redirects', async () => {
  const f = fixture(upstream('abc', '3'));
  assert.equal((await handleIngest(request(), env, f.deps)).status, 201);
  assert.equal(f.saved.get(valid.key), 'abc');
  assert.equal(f.options()?.redirect, 'manual');
  assert.equal(new Headers(f.options()?.headers).get('authorization'), null);
});

test('worker rejects redirects, unknown or excessive length, encoding and size mismatch', async () => {
  for (const source of [upstream('abc', '3', 302), upstream('abc'), upstream('abc', '11'), upstream('abc', '3', 200, 'gzip'), upstream('abc', '2'), upstream('abc', '4')]) {
    const f = fixture(source);
    assert.ok((await handleIngest(request(), env, f.deps)).status >= 400);
    assert.equal(f.saved.size, 0);
  }
});
