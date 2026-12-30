import type { Pool } from 'pg';
import type { Artifact, ArtifactRepository, ObjectHead, Reservation } from '../../../packages/core/artifacts.ts';
import { DriveError } from '../../../packages/core/security.ts';

type Row = { id: string; owner_id: string; name: string; mime: string; mode: Artifact['mode']; reserved_bytes: string; size_bytes: string | null; etag: string | null; state: Artifact['state']; created_at: Date; available_at: Date | null };
const fromRow = (r: Row): Artifact => ({ id: r.id, owner: r.owner_id, name: r.name, mime: r.mime, mode: r.mode, reservedBytes: Number(r.reserved_bytes), size: r.size_bytes === null ? null : Number(r.size_bytes), etag: r.etag, state: r.state, createdAt: r.created_at, availableAt: r.available_at });

export class PgArtifacts implements ArtifactRepository {
  constructor(private readonly pool: Pool) {}
  async reserve(input: Reservation, maxTotal: number, maxRecords: number): Promise<Artifact> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [input.owner]);
      const { rows: [quota] } = await client.query<{ used: string; count: string }>('SELECT COALESCE(sum(COALESCE(size_bytes,reserved_bytes)),0) AS used, count(*) AS count FROM artifacts WHERE owner_id=$1', [input.owner]);
      if (BigInt(quota.used) + BigInt(input.reservedBytes) > BigInt(maxTotal) || Number(quota.count) >= maxRecords) throw new DriveError('quota', 'Artifact quota exceeded.');
      const { rows: [row] } = await client.query<Row>('INSERT INTO artifacts(id,owner_id,name,mime,mode,reserved_bytes) VALUES($1,$2,$3,$4,$5,$6) RETURNING *', [input.id, input.owner, input.name, input.mime, input.mode, input.reservedBytes]);
      await client.query('COMMIT');
      return fromRow(row);
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async get(owner: string, id: string) {
    const { rows: [row] } = await this.pool.query<Row>('SELECT * FROM artifacts WHERE owner_id=$1 AND id=$2', [owner, id]);
    return row ? fromRow(row) : null;
  }

  async publish(owner: string, id: string, head: ObjectHead) {
    const { rows: [row] } = await this.pool.query<Row>(`UPDATE artifacts SET state='available', size_bytes=$3, etag=$4, available_at=now()
      WHERE owner_id=$1 AND id=$2 AND state='pending' AND mime=$5 AND reserved_bytes >= $3 AND (mode='source' OR reserved_bytes=$3) RETURNING *`, [owner,id,head.size,head.etag,head.mime]);
    if (row) return fromRow(row);
    const existing = await this.get(owner,id);
    if (existing?.state === 'available' && existing.size === head.size && existing.etag === head.etag && existing.mime === head.mime) return existing;
    throw new DriveError('not_found', 'Artifact not found or reservation changed.');
  }

  async search(owner: string, query: string, limit: number) {
    const { rows } = await this.pool.query<Row>(`SELECT * FROM artifacts WHERE owner_id=$1 AND state='available' AND strpos(lower(name),lower($2))>0 ORDER BY created_at DESC,id LIMIT $3`, [owner,query,limit]);
    return rows.map(fromRow);
  }
}
