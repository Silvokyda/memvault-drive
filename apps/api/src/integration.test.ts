import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import pg from 'pg';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { PgArtifacts } from './repository.ts';

type Result = { artifactId: string; state: string; upload: { url: string; headers: Record<string, string> }; download: { url: string }; sizeBytes: number };
const enabled = process.env.RUN_LIVE_INTEGRATION === '1';
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

test('live PostgreSQL: concurrent quota reservations are atomic', { skip: !enabled, timeout: 30_000 }, async () => {
  const config = loadConfig();
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  const repository = new PgArtifacts(pool);
  const owner = `quota-test-${randomUUID()}`;
  try {
    const results = await Promise.allSettled(Array.from({ length: 3 }, () => repository.reserve({ id: randomUUID(), owner, name: 'quota.txt', mime: 'text/plain', mode: 'direct', reservedBytes: 5 }, 10, 10)));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 2);
    const failed = results.find(r => r.status === 'rejected');
    assert.equal(failed?.status === 'rejected' && failed.reason.code, 'quota');
  } finally {
    // These reservations never had upload capabilities issued and have no R2 objects.
    await pool.query('DELETE FROM artifacts WHERE owner_id=$1', [owner]);
    await pool.end();
  }
});

test('live MCP / PostgreSQL / R2: transfer, immutability, discovery and isolation', { skip: !enabled, timeout: 180_000 }, async () => {
  const config = loadConfig();
  const tokenA = randomBytes(32).toString('hex'), tokenB = randomBytes(32).toString('hex');
  const app = await createApp({ ...config, bindHost: '127.0.0.1', auth: { mode: 'dev', tokens: { [tokenA]: `integration-${randomUUID()}`, [tokenB]: `integration-${randomUUID()}` } } });
  const clients: Client[] = [];
  try {
    await app.listen(0, '127.0.0.1');
    const url = new URL('/mcp', await app.getUrl());
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
    const connect = async (token: string, name: string) => {
      const client = new Client({ name, version: '1.0.0' }); clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      return client;
    };
    const sender = await connect(tokenA, 'integration-sender');
    const receiver = await connect(tokenA, 'integration-receiver');
    const stranger = await connect(tokenB, 'integration-stranger');
    const { tools } = await sender.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), ['get_artifact', 'prepare_upload', 'save_artifact', 'search_artifacts']);
    assert.deepEqual(tools.find(t => t.name === 'save_artifact')?._meta?.['openai/fileParams'], ['file']);
    const invoke = async (client: Client, name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, `Tool ${name} failed`);
      return (result.structuredContent as { result: unknown }).result;
    };
    const bytes = Buffer.from('MemVault Drive cross-client integration fixture.');
    const a = await invoke(sender, 'prepare_upload', { name: 'integration.txt', mimeType: 'text/plain', sizeBytes: bytes.length }) as Result;
    assert.deepEqual(await invoke(receiver, 'search_artifacts', {}), []);
    assert.equal((await stranger.callTool({ name: 'save_artifact', arguments: { artifactId: a.artifactId } })).isError, true);
    const put = async (body: Buffer, headers: Record<string, string>) => {
      const result = await fetch(a.upload.url, { method: 'PUT', headers, body: Uint8Array.from(body), redirect: 'error' });
      await result.body?.cancel();
      return result.ok;
    };
    const wrongSize = Buffer.concat([bytes, Buffer.from('x')]);
    assert.equal(await put(wrongSize, { ...a.upload.headers, 'content-length': String(wrongSize.length) }), false, 'R2 accepted wrong signed size');
    assert.equal(await put(bytes, { ...a.upload.headers, 'content-type': 'image/png' }), false, 'R2 accepted wrong signed MIME');
    const { 'if-none-match': _removed, ...missingCondition } = a.upload.headers;
    assert.equal(await put(bytes, missingCondition), false, 'R2 accepted a missing write-once condition');
    assert.ok(await put(bytes, a.upload.headers), 'Correct signed PUT was rejected');
    assert.equal(await put(Buffer.alloc(bytes.length, 65), a.upload.headers), false, 'R2 permitted an overwrite');
    assert.equal((await invoke(sender, 'save_artifact', { artifactId: a.artifactId }) as Result).state, 'available');
    assert.equal((await invoke(receiver, 'search_artifacts', { query: 'integration' }) as Result[]).length, 1);
    assert.deepEqual(await invoke(stranger, 'search_artifacts', {}), []);
    assert.equal((await stranger.callTool({ name: 'get_artifact', arguments: { artifactId: a.artifactId } })).isError, true);
    const got = await invoke(receiver, 'get_artifact', { artifactId: a.artifactId }) as Result;
    const downloaded = await fetch(got.download.url, { redirect: 'error' });
    assert.ok(downloaded.ok, 'Presigned GET failed');
    assert.match(downloaded.headers.get('content-disposition') ?? '', /^attachment/i);
    assert.equal(sha(new Uint8Array(await downloaded.arrayBuffer())), sha(bytes));

    // Explicit optional live Worker test: use an operator-authorized HTTPS fixture and its known hash.
    if (process.env.LIVE_SOURCE_URL) {
      const expectedHash = process.env.LIVE_SOURCE_SHA256;
      assert.match(expectedHash ?? '', /^[0-9a-f]{64}$/);
      const source = await invoke(sender, 'save_artifact', { file: { file_id: 'integration-fixture', download_url: process.env.LIVE_SOURCE_URL, file_name: 'source-fixture.txt', mime_type: 'text/plain' } }) as Result;
      assert.equal(source.state, 'available');
      const retrieval = await invoke(receiver, 'get_artifact', { artifactId: source.artifactId }) as Result;
      const transfer = await fetch(retrieval.download.url, { redirect: 'error' });
      assert.ok(transfer.ok);
      assert.equal(sha(new Uint8Array(await transfer.arrayBuffer())), expectedHash);
    }
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    await app.close();
  }
});
