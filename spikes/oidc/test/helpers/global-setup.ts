import pg from 'pg';
import { DATABASE_URL, SCHEMA_SQL } from '../../src/db.ts';

export default async function setup() {
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  try {
    await pool.query(SCHEMA_SQL);
  } finally {
    await pool.end();
  }
}
