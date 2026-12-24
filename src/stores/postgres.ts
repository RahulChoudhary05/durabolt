import pg from "pg";
import type { Pool, PoolClient, PoolConfig } from "pg";
import type {
  IdempotencyBeginResult,
  IdempotencyRecord,
  NewOutboxMessage,
  OutboxCounts,
  OutboxListOptions,
  OutboxMessage,
  OutboxStatus,
  PurgeResult,
  SqlExecutor,
  SqlTx,
  Store,
  Tx,
} from "../types.js";
import { generateId, now as defaultNow, PENDING_PURGE_GRACE_MS } from "../util.js";

/** Advisory-lock key serialising concurrent `migrate()` calls ("durabolt"). */
const MIGRATE_LOCK = "7238539283654241396";
const NOTIFY_CHANNEL = "durabolt_outbox";
const RECONNECT_MS = 5_000;

/** Options for {@link PostgresStore}. */
export interface PostgresStoreOptions {
  /** An existing `pg` Pool to use. Not closed by {@link PostgresStore.close}. */
  pool?: Pool;
  /** A connection string; a Pool is created and owned by the store. */
  connectionString?: string;
  /** Any additional `pg` PoolConfig, merged with `connectionString`. */
  poolConfig?: PoolConfig;
  /**
   * Wake outbox workers through Postgres `LISTEN/NOTIFY` as soon as a message
   * commits, instead of on their next poll. Enable it on both the enqueuing and
   * the worker processes. Each running worker then holds one dedicated pool
   * connection. Needs a session-level connection: it does not work through
   * PgBouncer in transaction-pooling mode (workers simply keep polling).
   * Default false.
   */
  notify?: boolean;
  /**
   * Called when an idle pooled connection fails (e.g. the database restarted).
   * The pool replaces it automatically. Only applies to a store-owned pool.
   */
  onPoolError?: (error: Error) => void;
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
  private readonly notifyEnabled: boolean;

  constructor(options: PostgresStoreOptions = {}) {
    this.clock = options.clock ?? defaultNow;
    this.notifyEnabled = options.notify ?? false;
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
      // Without a listener, node would turn a dropped idle connection into an
      // uncaught 'error' event and take the whole process down.
      this.pool.on("error", (error) => options.onPoolError?.(error));
    }
  }

  async migrate(): Promise<void> {
    // A multi-statement query is one implicit transaction, so the lock is held
    // until every object exists. Concurrent `IF NOT EXISTS` DDL is not safe alone.
    await this.pool.query(`
      SELECT pg_advisory_xact_lock(${MIGRATE_LOCK});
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
    // One round trip: reserve the key, or return the live record that blocks it.
    // `live` runs first so replaying a completed key never takes a row lock.
    const reclaimable = (t: string) => `(
        (${t}.status = 'pending' AND $4::bigint IS NOT NULL AND ${t}.updated_at <= $4::bigint)
        OR ((${t}.status <> 'pending' OR $4::bigint IS NULL)
            AND ${t}.expires_at IS NOT NULL AND ${t}.expires_at <= $2::bigint)
      )`;
    const sql = `
      WITH live AS (
        SELECT status, response FROM durabolt_idempotency k
        WHERE key = $1 AND NOT ${reclaimable("k")}
      ), reserved AS (
        INSERT INTO durabolt_idempotency AS k
          (key, status, response, created_at, updated_at, expires_at)
        SELECT $1, 'pending', NULL, $2::bigint, $2::bigint, $2::bigint + $3::bigint
        WHERE NOT EXISTS (SELECT 1 FROM live)
        ON CONFLICT (key) DO UPDATE SET
          status = 'pending', response = NULL,
          created_at = GREATEST(EXCLUDED.created_at, k.created_at + 1),
          updated_at = EXCLUDED.updated_at,
          expires_at = GREATEST(EXCLUDED.created_at, k.created_at + 1) + $3::bigint
        WHERE ${reclaimable("k")}
        RETURNING created_at
      )
      SELECT 'new' AS status, NULL::jsonb AS response, created_at FROM reserved
      UNION ALL
      SELECT status, response, NULL::bigint FROM live`;

    for (;;) {
      const ts = this.clock();
      const staleBefore = staleAfterMs === undefined ? null : ts - staleAfterMs;
      const result = await this.pool.query(sql, [key, ts, ttlMs, staleBefore]);
      const row = result.rows[0] as Row | undefined;
      // No row: a concurrent caller committed after our snapshot. Look again.
      if (!row) continue;
      if (row["status"] === "new") return { status: "new", token: Number(row["created_at"]) };
      if (row["status"] === "completed") {
        return { status: "completed", response: row["response"] };
      }
      return { status: "pending" };
    }
  }

  async idempotencyComplete(key: string, response: unknown, token?: number): Promise<void> {
    const json = response === undefined ? null : JSON.stringify(response);
    // The TTL is how long the *result* is valid, so it counts from completion.
    await this.pool.query(
      `UPDATE durabolt_idempotency
       SET status = 'completed', response = $2::jsonb, updated_at = $3::bigint,
           expires_at = expires_at + ($3::bigint - created_at)
       WHERE key = $1 AND ($4::bigint IS NULL OR created_at = $4::bigint)`,
      [key, json, this.clock(), token ?? null],
    );
  }

  async idempotencyFail(key: string, token?: number): Promise<void> {
    await this.pool.query(
      `DELETE FROM durabolt_idempotency
       WHERE key = $1 AND ($2::bigint IS NULL OR created_at = $2::bigint)`,
      [key, token ?? null],
    );
  }

  async idempotencyHeartbeat(key: string, token?: number): Promise<void> {
    await this.pool.query(
      `UPDATE durabolt_idempotency SET updated_at = $2
       WHERE key = $1 AND status = 'pending' AND ($3::bigint IS NULL OR created_at = $3::bigint)`,
      [key, this.clock(), token ?? null],
    );
  }

  async idempotencyGet(key: string): Promise<IdempotencyRecord | null> {
    const ts = this.clock();
    const result = await this.pool.query(
      `SELECT key, status, response, created_at, updated_at, expires_at
       FROM durabolt_idempotency
       WHERE key = $1 AND (status = 'pending' OR expires_at IS NULL OR expires_at > $2)`,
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

  async transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    let broken: Error | undefined;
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
      } catch (rollbackError) {
        // Unknown transaction state: destroy the connection, never reuse it.
        broken = rollbackError as Error;
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  async outboxEnqueue(message: NewOutboxMessage, tx?: Tx | SqlExecutor): Promise<OutboxMessage> {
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

    const db: SqlExecutor = (tx as SqlExecutor | undefined)?.query ? (tx as SqlExecutor) : this.pool;

    const inserted = await db.query(sql, params);
    const row = inserted.rows[0] as Row | undefined;
    if (row) {
      // Transactional: Postgres delivers it only if and when `db` commits.
      if (this.notifyEnabled) await db.query(`SELECT pg_notify($1, '')`, [NOTIFY_CHANNEL]);
      return mapOutboxRow(row);
    }

    // Duplicate id: return the message that already exists. Read through the same
    // handle, because it may have been enqueued earlier in this very transaction.
    const existing = await db.query(`SELECT * FROM durabolt_outbox WHERE id = $1`, [id]);
    return mapOutboxRow(existing.rows[0] as Row);
  }

  async outboxClaim(limit: number, now: number, leaseMs: number): Promise<OutboxMessage[]> {
    const result = await this.pool.query(
      `WITH due AS MATERIALIZED (
         SELECT id, available_at AS due_at FROM durabolt_outbox
         WHERE status = 'pending' AND available_at <= $2
         ORDER BY available_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       UPDATE durabolt_outbox o
       SET available_at = $1, updated_at = $2
       FROM due WHERE o.id = due.id
       RETURNING o.*, due.due_at`,
      [now + leaseMs, now, limit],
    );
    // UPDATE ... RETURNING has no defined order: restore oldest-due-first.
    return (result.rows as Row[])
      .sort(
        (a, b) =>
          Number(a["due_at"]) - Number(b["due_at"]) ||
          Number(a["created_at"]) - Number(b["created_at"]),
      )
      .map(mapOutboxRow);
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
    lease?: number,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE durabolt_outbox
       SET attempts = $2, available_at = $3, last_error = $4, updated_at = $5
       WHERE id = $1 AND status = 'pending' AND ($6::bigint IS NULL OR available_at = $6::bigint)`,
      [id, attempts, availableAt, error, this.clock(), lease ?? null],
    );
  }

  async outboxMarkDead(id: string, attempts: number, error: string, lease?: number): Promise<void> {
    await this.pool.query(
      `UPDATE durabolt_outbox
       SET status = 'dead', attempts = $2, last_error = $3, updated_at = $4
       WHERE id = $1 AND status = 'pending' AND ($5::bigint IS NULL OR available_at = $5::bigint)`,
      [id, attempts, error, this.clock(), lease ?? null],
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

  async outboxList(options: OutboxListOptions = {}): Promise<OutboxMessage[]> {
    const result = await this.pool.query(
      `SELECT * FROM durabolt_outbox
       WHERE $1::text IS NULL OR status = $1::text
       ORDER BY updated_at DESC LIMIT $2`,
      [options.status ?? null, options.limit ?? 100],
    );
    return (result.rows as Row[]).map(mapOutboxRow);
  }

  async outboxRedrive(ids?: string[]): Promise<number> {
    const result = await this.pool.query(
      `UPDATE durabolt_outbox
       SET status = 'pending', attempts = 0, available_at = $1, updated_at = $1
       WHERE status = 'dead' AND ($2::text[] IS NULL OR id = ANY($2::text[]))`,
      [this.clock(), ids ?? null],
    );
    const count = result.rowCount ?? 0;
    if (count > 0 && this.notifyEnabled) {
      await this.pool.query(`SELECT pg_notify($1, '')`, [NOTIFY_CHANNEL]);
    }
    return count;
  }

  async outboxSubscribe(onReady: () => void): Promise<(() => Promise<void>) | null> {
    if (!this.notifyEnabled) return null;
    let client: PoolClient | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const connect = async (): Promise<void> => {
      const next = await this.pool.connect();
      const lost = (error?: Error) => {
        if (client !== next) return;
        client = null;
        next.release(error ?? true);
        retry();
      };
      next.on("error", lost);
      next.on("end", () => lost());
      next.on("notification", onReady);
      client = next;
      try {
        await next.query(`LISTEN ${NOTIFY_CHANNEL}`);
      } catch (error) {
        lost(error as Error);
        return;
      }
      if (closed) return lost();
      onReady(); // anything enqueued while we were not listening
    };
    // Polling continues meanwhile, so a lost listener only costs latency.
    const retry = () => {
      if (closed) return;
      timer = setTimeout(() => void connect().catch(retry), RECONNECT_MS);
      timer.unref?.();
    };

    await connect().catch(retry);
    return async () => {
      closed = true;
      clearTimeout(timer);
      const current = client;
      client = null;
      // Destroy rather than return a connection that is still LISTENing.
      current?.release(true);
    };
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
         WHERE expires_at IS NOT NULL AND expires_at <= $1
           AND (status = 'completed' OR updated_at <= $2)`,
        // Leave a recently heart-beaten reservation alone: it is still running.
        [ts, ts - PENDING_PURGE_GRACE_MS],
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
