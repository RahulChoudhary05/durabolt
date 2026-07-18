import pg from "pg";
import type { Pool, PoolClient, PoolConfig } from "pg";
import type {
  IdempotencyBeginResult,
  IdempotencyRecord,
  NewOutboxMessage,
  OutboxCounts,
  OutboxMessage,
  OutboxStatus,
  PurgeResult,
  SqlTx,
  Store,
  Tx,
} from "../types.js";
import { generateId, now as defaultNow } from "../util.js";

/** Options for {@link PostgresStore}. */
export interface PostgresStoreOptions {
  /** An existing `pg` Pool to use. Not closed by {@link PostgresStore.close}. */
  pool?: Pool;
  /** A connection string; a Pool is created and owned by the store. */
  connectionString?: string;
  /** Any additional `pg` PoolConfig, merged with `connectionString`. */
  poolConfig?: PoolConfig;
  /** Injectable clock (for tests). */
  clock?: () => number;
}

interface Row {
  [column: string]: unknown;
}

/**
 * A production-grade {@link Store} backed by PostgreSQL.
 *
 * Uses `INSERT ... ON CONFLICT` for atomic idempotency reservation and
 * `FOR UPDATE SKIP LOCKED` for safe concurrent outbox draining across many
 * workers. Requires the `pg` package as a peer dependency.
 *
 * @example
 * ```ts
 * import { PostgresStore } from "durabolt/postgres";
 * const store = new PostgresStore({ connectionString: process.env.DATABASE_URL });
 * await store.migrate();
 * ```
 */
export class PostgresStore implements Store {
  private readonly pool: Pool;
  private readonly ownsPool: boolean;
  private readonly clock: () => number;

  constructor(options: PostgresStoreOptions = {}) {
    this.clock = options.clock ?? defaultNow;
    if (options.pool) {
      this.pool = options.pool;
      this.ownsPool = false;
    } else {
      const { Pool } = pg;
      this.pool = new Pool({
        connectionString: options.connectionString,
        ...options.poolConfig,
      });
      this.ownsPool = true;
    }
  }

  async migrate(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS durabolt_idempotency (
        key         TEXT PRIMARY KEY,
        status      TEXT NOT NULL,
        response    JSONB,
        created_at  BIGINT NOT NULL,
        updated_at  BIGINT NOT NULL,
        expires_at  BIGINT
      );
      CREATE INDEX IF NOT EXISTS durabolt_idem_expires_idx
        ON durabolt_idempotency (expires_at);

      CREATE TABLE IF NOT EXISTS durabolt_outbox (
        id           TEXT PRIMARY KEY,
        topic        TEXT NOT NULL,
        payload      JSONB,
        headers      JSONB NOT NULL DEFAULT '{}'::jsonb,
        status       TEXT NOT NULL DEFAULT 'pending',
        attempts     INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 10,
        available_at BIGINT NOT NULL,
        created_at   BIGINT NOT NULL,
        updated_at   BIGINT NOT NULL,
        last_error   TEXT,
        url          TEXT,
        secret       TEXT
      );
      CREATE INDEX IF NOT EXISTS durabolt_outbox_ready_idx
        ON durabolt_outbox (status, available_at);
    `);
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }

  // ---- idempotency ----

  async idempotencyBegin(
    key: string,
    ttlMs: number | null,
    staleAfterMs?: number,
  ): Promise<IdempotencyBeginResult> {
    const ts = this.clock();
    const expiresAt = ttlMs === null ? null : ts + ttlMs;
    const staleBefore = staleAfterMs === undefined ? null : ts - staleAfterMs;

    // Drop a reservation that is safe to reclaim: either the result has expired,
    // or it is a `pending` reservation whose holder went silent past the stale
    // window (crash recovery — otherwise the key would block until the TTL).
    await this.pool.query(
      `DELETE FROM durabolt_idempotency
       WHERE key = $1
         AND (
           (expires_at IS NOT NULL AND expires_at <= $2)
           OR ($3::bigint IS NOT NULL AND status = 'pending' AND updated_at <= $3::bigint)
         )`,
      [key, ts, staleBefore],
    );

    const inserted = await this.pool.query(
      `INSERT INTO durabolt_idempotency (key, status, response, created_at, updated_at, expires_at)
       VALUES ($1, 'pending', NULL, $2, $2, $3)
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [key, ts, expiresAt],
    );
    if (inserted.rowCount && inserted.rowCount > 0) {
      return { status: "new" };
    }

    const existing = await this.pool.query(
      `SELECT status, response FROM durabolt_idempotency WHERE key = $1`,
      [key],
    );
    const row = existing.rows[0] as Row | undefined;
    if (!row) {
      // Lost a race with a concurrent expiry/delete — retry the reservation.
      return this.idempotencyBegin(key, ttlMs, staleAfterMs);
    }
    if (row["status"] === "completed") {
      return { status: "completed", response: row["response"] };
    }
    return { status: "pending" };
  }

  async idempotencyComplete(key: string, response: unknown): Promise<void> {
    const ts = this.clock();
    const json = response === undefined ? null : JSON.stringify(response);
    await this.pool.query(
      `UPDATE durabolt_idempotency
       SET status = 'completed', response = $2::jsonb, updated_at = $3
       WHERE key = $1`,
      [key, json, ts],
    );
  }

  async idempotencyFail(key: string): Promise<void> {
    await this.pool.query(`DELETE FROM durabolt_idempotency WHERE key = $1`, [key]);
  }

  async idempotencyHeartbeat(key: string): Promise<void> {
    await this.pool.query(
      `UPDATE durabolt_idempotency SET updated_at = $2 WHERE key = $1 AND status = 'pending'`,
      [key, this.clock()],
    );
  }

  async idempotencyGet(key: string): Promise<IdempotencyRecord | null> {
    const ts = this.clock();
    const result = await this.pool.query(
      `SELECT key, status, response, created_at, updated_at, expires_at
       FROM durabolt_idempotency
       WHERE key = $1 AND (expires_at IS NULL OR expires_at > $2)`,
      [key, ts],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) return null;
    return {
      key: String(row["key"]),
      status: row["status"] as IdempotencyRecord["status"],
      response: row["response"] ?? null,
      createdAt: Number(row["created_at"]),
      updatedAt: Number(row["updated_at"]),
      expiresAt: row["expires_at"] === null ? null : Number(row["expires_at"]),
    };
  }

  // ---- outbox ----

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const tx: SqlTx = {
        raw: client,
        query: (text, params) =>
          client.query(text, params as unknown[]).then((r) => ({ rows: r.rows })),
      };
      const result = await fn(tx);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* ignore rollback errors */
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async outboxEnqueue(message: NewOutboxMessage, tx?: Tx): Promise<OutboxMessage> {
    const ts = this.clock();
    const id = message.id ?? generateId();
    const params = [
      id,
      message.topic,
      JSON.stringify(message.payload ?? null),
      JSON.stringify(message.headers ?? {}),
      message.maxAttempts ?? 10,
      message.availableAt ?? ts,
      ts,
      message.url ?? null,
      message.secret ?? null,
    ];
    const sql = `INSERT INTO durabolt_outbox
        (id, topic, payload, headers, status, attempts, max_attempts, available_at, created_at, updated_at, last_error, url, secret)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, 'pending', 0, $5, $6, $7, $7, NULL, $8, $9)
       ON CONFLICT (id) DO NOTHING
       RETURNING *`;

    const runner = (tx as SqlTx | undefined)?.query
      ? (tx as SqlTx).query.bind(tx)
      : (text: string, p?: unknown[]) => this.pool.query(text, p as unknown[]).then((r) => ({ rows: r.rows }));

    const result = await runner(sql, params);
    const row = result.rows[0] as Row | undefined;
    if (row) return mapOutboxRow(row);

    // Duplicate id: return the message that already exists.
    const existing = await this.pool.query(`SELECT * FROM durabolt_outbox WHERE id = $1`, [id]);
    return mapOutboxRow(existing.rows[0] as Row);
  }

  async outboxClaim(limit: number, now: number, leaseMs: number): Promise<OutboxMessage[]> {
    const result = await this.pool.query(
      `UPDATE durabolt_outbox
       SET available_at = $1, updated_at = $2
       WHERE id IN (
         SELECT id FROM durabolt_outbox
         WHERE status = 'pending' AND available_at <= $2
         ORDER BY available_at
         FOR UPDATE SKIP LOCKED
         LIMIT $3
       )
       RETURNING *`,
      [now + leaseMs, now, limit],
    );
    return result.rows.map((r) => mapOutboxRow(r as Row));
  }

  async outboxMarkDelivered(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE durabolt_outbox SET status = 'delivered', updated_at = $2 WHERE id = $1`,
      [id, this.clock()],
    );
  }

  async outboxReschedule(
    id: string,
    attempts: number,
    availableAt: number,
    error: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE durabolt_outbox
       SET attempts = $2, available_at = $3, last_error = $4, status = 'pending', updated_at = $5
       WHERE id = $1`,
      [id, attempts, availableAt, error, this.clock()],
    );
  }

  async outboxMarkDead(id: string, attempts: number, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE durabolt_outbox
       SET status = 'dead', attempts = $2, last_error = $3, updated_at = $4
       WHERE id = $1`,
      [id, attempts, error, this.clock()],
    );
  }

  async outboxGet(id: string): Promise<OutboxMessage | null> {
    const result = await this.pool.query(`SELECT * FROM durabolt_outbox WHERE id = $1`, [id]);
    const row = result.rows[0] as Row | undefined;
    return row ? mapOutboxRow(row) : null;
  }

  async outboxCounts(): Promise<OutboxCounts> {
    const result = await this.pool.query(
      `SELECT status, COUNT(*)::int AS count FROM durabolt_outbox GROUP BY status`,
    );
    const counts: OutboxCounts = { pending: 0, delivered: 0, dead: 0 };
    for (const row of result.rows as Row[]) {
      const status = row["status"] as OutboxStatus;
      if (status in counts) counts[status] = Number(row["count"]);
    }
    return counts;
  }

  /**
   * Delete old rows so the tables do not grow unbounded. Removes delivered
   * outbox messages older than `deliveredOlderThanMs` and expired idempotency
   * records. Returns how many rows of each kind were removed. Run periodically
   * (e.g. from a cron) in long-lived deployments. Dead-lettered messages are
   * never purged — they are kept for inspection and manual replay.
   */
  async purge(
    options: { deliveredOlderThanMs?: number; expiredIdempotency?: boolean } = {},
  ): Promise<PurgeResult> {
    const ts = this.clock();
    const result: PurgeResult = { outboxDeleted: 0, idempotencyDeleted: 0 };

    if (options.deliveredOlderThanMs !== undefined) {
      const outbox = await this.pool.query(
        `DELETE FROM durabolt_outbox
         WHERE status = 'delivered' AND updated_at <= $1`,
        [ts - options.deliveredOlderThanMs],
      );
      result.outboxDeleted = outbox.rowCount ?? 0;
    }

    if (options.expiredIdempotency !== false) {
      const idem = await this.pool.query(
        `DELETE FROM durabolt_idempotency
         WHERE expires_at IS NOT NULL AND expires_at <= $1`,
        [ts],
      );
      result.idempotencyDeleted = idem.rowCount ?? 0;
    }

    return result;
  }
}

function mapOutboxRow(row: Row): OutboxMessage {
  return {
    id: String(row["id"]),
    topic: String(row["topic"]),
    payload: row["payload"] ?? null,
    headers: (row["headers"] as Record<string, string>) ?? {},
    status: row["status"] as OutboxStatus,
    attempts: Number(row["attempts"]),
    maxAttempts: Number(row["max_attempts"]),
    availableAt: Number(row["available_at"]),
    createdAt: Number(row["created_at"]),
    updatedAt: Number(row["updated_at"]),
    lastError: (row["last_error"] as string | null) ?? null,
    url: (row["url"] as string | null) ?? null,
    secret: (row["secret"] as string | null) ?? null,
  };
}
