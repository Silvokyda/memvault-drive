import { readFile } from 'node:fs/promises';
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const pool = new pg.Pool({ connectionString });
try {
  const sql = await readFile(new URL('../migrations/001_artifacts.sql', import.meta.url), 'utf8');
  await pool.query(sql);
  console.log('Artifact schema ready.');
} finally { await pool.end(); }
