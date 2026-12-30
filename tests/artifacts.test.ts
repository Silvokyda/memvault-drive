import test from 'node:test';
import assert from 'node:assert/strict';
import { Artifacts, type Artifact, type ArtifactRepository, type ObjectHead, type ObjectStore, type TransferClient, type Reservation } from '../packages/core/artifacts.ts';
import { DriveError } from '../packages/core/security.ts';

class MemoryRepo implements ArtifactRepository {
  rows = new Map<string, Artifact>();
  async reserve(input: Reservation, maxTotal: number, maxRecords: number) {
    const owned = [...this.rows.values()].filter(a => a.owner === input.owner);
    if (owned.length >= maxRecords || owned.reduce((sum, a) => sum + (a.size ?? a.reservedBytes), input.reservedBytes) > maxTotal) throw new DriveError('quota', 'Artifact quota exceeded.');
    const a: Artifact = { ...input, size: null, etag: null, state: 'pending', createdAt: new Date(), availableAt: null };
    this.rows.set(a.id, a); return a;
  }
  async get(owner: string, id: string) { const a = this.rows.get(id); return a?.owner === owner ? a : null; }
  async publish(owner: string, id: string, head: ObjectHead) {
    const a = await this.get(owner, id); if (!a) throw new Error('not found');
    const result: Artifact = { ...a, state: 'available', size: head.size, etag: head.etag, availableAt: new Date() };
    this.rows.set(id, result); return result;
  }
  async search(owner: string, query: string, limit: number) { return [...this.rows.values()].filter(a => a.owner === owner && a.state === 'available' && a.name.includes(query)).slice(0, limit); }
}

function fixture() {
  const repo = new MemoryRepo();
  const objects = new Map<string, ObjectHead>();
  const store: ObjectStore = {
    async prepare() { return { url: 'https://upload.invalid', headers: {}, expiresIn: 300 }; },
    async head(key) { return objects.get(key) ?? null; },
    async download() { return { url: 'https://download.invalid', headers: {}, expiresIn: 120 }; },
  };
  const transfer: TransferClient = { async ingest({key,mime}) { objects.set(key, { size: 4, mime, etag: 'source-etag' }); } };
  const service = new Artifacts(repo, store, transfer, { maxBytes: 10, maxTotal: 20, maxRecords: 3, allowedHosts: new Set(['files.provider.com']) });
  return { service, objects, repo, transfer };
}

test('prepare, pending invisibility, cross-owner denial, metadata verification, idempotent finish and retrieval', async () => {
  const { service, objects } = fixture();
  const a = await service.prepare('alice', { name: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 5 });
  assert.equal(a.state, 'pending');
  assert.deepEqual(await service.search('alice'), []);
  await assert.rejects(service.get('alice', a.artifactId), { code: 'not_found' });
  await assert.rejects(service.finalize('alice', a.artifactId), { code: 'pending' });
  await assert.rejects(service.finalize('bob', a.artifactId), { code: 'not_found' });
  const key = `artifacts/${a.artifactId}`;
  for (const head of [{ size: 4, mime: 'application/pdf', etag: 'etag' }, { size: 6, mime: 'application/pdf', etag: 'etag' }, { size: 5, mime: 'image/png', etag: 'etag' }, { size: 5, mime: 'application/pdf', etag: '' }]) {
    objects.set(key, head); await assert.rejects(service.finalize('alice', a.artifactId), { code: 'invalid' });
  }
  objects.set(key, { size: 5, mime: 'application/pdf', etag: 'etag' });
  assert.equal((await service.finalize('alice', a.artifactId)).state, 'available');
  assert.equal((await service.finalize('alice', a.artifactId)).sizeBytes, 5);
  assert.equal((await service.search('alice', 'report')).length, 1);
  assert.deepEqual(await service.search('bob'), []);
  await assert.rejects(service.get('bob', a.artifactId), { code: 'not_found' });
  assert.equal((await service.get('alice', a.artifactId)).download.url, 'https://download.invalid');
  objects.set(key, { size: 5, mime: 'application/pdf', etag: 'changed' });
  await assert.rejects(service.get('alice', a.artifactId), { code: 'not_found' });
});

test('quota includes pending reservations and is isolated by owner', async () => {
  const { service } = fixture();
  const input = { name: 'a', mimeType: 'text/plain', sizeBytes: 10 };
  await service.prepare('alice', input); await service.prepare('alice', input);
  await assert.rejects(service.prepare('alice', { ...input, sizeBytes: 1 }), { code: 'quota' });
  await assert.rejects(service.prepare('bob', { ...input, sizeBytes: 11 }), { code: 'invalid' });
  assert.equal((await service.prepare('bob', input)).state, 'pending');
});

test('record count limits small uploads separately from bytes', async () => {
  const { service } = fixture();
  const input = { name: 'a', mimeType: 'text/plain', sizeBytes: 1 };
  await service.prepare('alice', input); await service.prepare('alice', input); await service.prepare('alice', input);
  await assert.rejects(service.prepare('alice', input), { code: 'quota' });
});

test('authorized source ingestion is independently verified; source URL never stored', async () => {
  const { service, repo } = fixture();
  await assert.rejects(service.ingest('alice', { name: 'a', mimeType: 'text/plain', sourceUrl: 'https://evil.com/a' }), { code: 'forbidden' });
  assert.equal(repo.rows.size, 0);
  const a = await service.ingest('alice', { name: 'a', mimeType: 'text/plain', sourceUrl: 'https://files.provider.com/a?secret=abc' });
  assert.equal(a.state, 'available'); assert.equal(a.sizeBytes, 4);
  assert.ok(!JSON.stringify([...repo.rows.values()]).includes('secret=abc'));
});

test('worker failure leaves artifact pending and private', async () => {
  const { service, repo, transfer } = fixture();
  transfer.ingest = async () => { throw new Error('secret source url'); };
  await assert.rejects(service.ingest('alice', { name: 'a', mimeType: 'text/plain', sourceUrl: 'https://files.provider.com/a' }), error => error instanceof DriveError && error.code === 'transfer' && !error.message.includes('secret source url'));
  assert.equal(repo.rows.size, 1);
  assert.deepEqual(await service.search('alice'), []);
});
