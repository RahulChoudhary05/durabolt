import pg from "pg";

let _pool: pg.Pool | null = null;

export function getPool(): pg.Pool {
  if (!_pool) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is required for chaos tests");
    _pool = new pg.Pool({ connectionString: url, max: 20 });
  }
  return _pool;
}

export async function resetDb(): Promise<void> {
  const pool = getPool();
  await pool.query("DELETE FROM durabolt_outbox");
  await pool.query("DELETE FROM durabolt_idempotency");
}

export async function cleanupDb(): Promise<void> {
  if (_pool) {
    await _pool.end();
    _pool = null;
  }
}

export async function query(text: string, params?: unknown[]) {
  return getPool().query(text, params as any[]);
}
