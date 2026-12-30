import { randomUUID } from 'node:crypto';
import { artifactKey, artifactName, authorizedSource, DriveError, mimeType, positiveBytes } from './security.ts';

export type Artifact = {
  id: string; owner: string; name: string; mime: string; mode: 'direct' | 'source';
  reservedBytes: number; size: number | null; etag: string | null;
  state: 'pending' | 'available'; createdAt: Date; availableAt: Date | null;
};

export type Reservation = Pick<Artifact, 'id' | 'owner' | 'name' | 'mime' | 'mode' | 'reservedBytes'>;
export type ObjectHead = { size: number; mime: string; etag: string };
export type Upload = { url: string; headers: Record<string, string>; expiresIn: number };
export interface ArtifactRepository {
  reserve(input: Reservation, maxTotal: number, maxRecords: number): Promise<Artifact>;
  get(owner: string, id: string): Promise<Artifact | null>;
  publish(owner: string, id: string, head: ObjectHead): Promise<Artifact>;
  search(owner: string, query: string, limit: number): Promise<Artifact[]>;
}
export interface ObjectStore {
  prepare(key: string, mime: string, size: number): Promise<Upload>;
  head(key: string): Promise<ObjectHead | null>;
  download(key: string, name: string): Promise<Upload>;
}
export interface TransferClient {
  ingest(input: { key: string; sourceUrl: string; mime: string; maxBytes: number }): Promise<void>;
}
export type Limits = { maxBytes: number; maxTotal: number; maxRecords: number; allowedHosts: ReadonlySet<string> };

const present = (a: Artifact) => ({ artifactId: a.id, name: a.name, mimeType: a.mime, sizeBytes: a.size, state: a.state, createdAt: a.createdAt, availableAt: a.availableAt });

export class Artifacts {
  private repo: ArtifactRepository;
  private store: ObjectStore;
  private transfer: TransferClient;
  private limits: Limits;
  constructor(repo: ArtifactRepository, store: ObjectStore, transfer: TransferClient, limits: Limits) {
    this.repo = repo; this.store = store; this.transfer = transfer; this.limits = limits;
  }

  async prepare(owner: string, input: { name: string; mimeType: string; sizeBytes: number }) {
    const name = artifactName(input.name);
    const mime = mimeType(input.mimeType);
    const size = positiveBytes(input.sizeBytes, this.limits.maxBytes);
    const a = await this.repo.reserve({ id: randomUUID(), owner, name, mime, mode: 'direct', reservedBytes: size }, this.limits.maxTotal, this.limits.maxRecords);
    const upload = await this.store.prepare(artifactKey(a.id), mime, size);
    return { ...present(a), expectedSizeBytes: size, upload };
  }

  async ingest(owner: string, input: { name: string; mimeType: string; sourceUrl: string }) {
    const sourceUrl = authorizedSource(input.sourceUrl, this.limits.allowedHosts);
    const name = artifactName(input.name);
    const mime = mimeType(input.mimeType);
    const a = await this.repo.reserve({ id: randomUUID(), owner, name, mime, mode: 'source', reservedBytes: this.limits.maxBytes }, this.limits.maxTotal, this.limits.maxRecords);
    try {
      await this.transfer.ingest({ key: artifactKey(a.id), sourceUrl, mime, maxBytes: a.reservedBytes });
    } catch {
      // A timeout can occur after a successful write. Recover only from an independently verified immutable object.
      try { return await this.finalize(owner, a.id); } catch {
        throw new DriveError('transfer', `Transfer incomplete. Retry finalization with artifact ID ${a.id}; do not reuse the source URL in logs.`);
      }
    }
    return this.finalize(owner, a.id);
  }

  async finalize(owner: string, id: string) {
    artifactKey(id);
    const a = await this.repo.get(owner, id);
    if (!a) throw new DriveError('not_found', 'Artifact not found.');
    if (a.state === 'available') return present(a);
    const head = await this.store.head(artifactKey(id));
    if (!head) throw new DriveError('pending', 'Upload has not completed.');
    if (!Number.isSafeInteger(head.size) || head.size < 1 || head.size > a.reservedBytes || (a.mode === 'direct' && head.size !== a.reservedBytes) || head.mime !== a.mime || !head.etag) {
      throw new DriveError('invalid', 'Stored object does not match upload reservation.');
    }
    return present(await this.repo.publish(owner, id, head));
  }

  async search(owner: string, query = '', limit = 20) {
    if (typeof query !== 'string' || query.length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new DriveError('invalid', 'Invalid search query or limit.');
    return (await this.repo.search(owner, query, limit)).map(present);
  }

  async get(owner: string, id: string) {
    artifactKey(id);
    const a = await this.repo.get(owner, id);
    if (!a || a.state !== 'available') throw new DriveError('not_found', 'Artifact not found.');
    // Recheck availability; operator deletion or data drift must not yield a misleading successful response.
    const head = await this.store.head(artifactKey(id));
    if (!head || head.size !== a.size || head.etag !== a.etag || head.mime !== a.mime) throw new DriveError('not_found', 'Artifact not found.');
    return { ...present(a), download: await this.store.download(artifactKey(id), a.name) };
  }
}
