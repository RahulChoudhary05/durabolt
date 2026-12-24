/**
 * Core type contracts shared across durabolt.
 *
 * A {@link Store} is the single pluggable dependency. Everything else
 * (idempotency, outbox, webhooks) is built on top of it, so any backing
 * database can be supported by implementing this one interface.
 */

/** Lifecycle state of an idempotency key. */
export type IdempotencyStatus = "pending" | "completed";

/** A persisted idempotency record. */
export interface IdempotencyRecord {
  key: string;
  status: IdempotencyStatus;
  /** JSON-serialisable response captured on completion. */
  response: unknown;
  createdAt: number;
  updatedAt: number;
  /** Epoch-ms after which the record may be garbage-collected, or null to keep. */
  expiresAt: number | null;
}

/** Result of atomically reserving an idempotency key. */
export type IdempotencyBeginResult =
  | {
      status: "new";
      /**
       * Fencing token identifying *this* reservation. Pass it back to
       * `idempotencyComplete` / `idempotencyFail` / `idempotencyHeartbeat` so a
       * holder that stalled and lost its reservation cannot touch the new one.
       * Stores that do not support fencing may omit it.
       */
      token?: number;
    }
  | { status: "pending" }
  | { status: "completed"; response: unknown };

/** Delivery state of an outbox message. */
export type OutboxStatus = "pending" | "delivered" | "dead";

/** A persisted outbox message. */
export interface OutboxMessage {
  id: string;
  topic: string;
  payload: unknown;
  headers: Record<string, string>;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  /** Earliest epoch-ms at which this message may be (re)attempted. */
  availableAt: number;
  createdAt: number;
  updatedAt: number;
  lastError: string | null;
  /** HTTP target for webhook messages; null for in-process handler messages. */
  url: string | null;
  /** HMAC signing secret for webhook messages; null otherwise. */
  secret: string | null;
}

/** Input shape for enqueuing a new outbox message. */
export interface NewOutboxMessage {
  /** Optional stable id for de-duplication. Generated when omitted. */
  id?: string;
  topic: string;
  payload: unknown;
  headers?: Record<string, string>;
  maxAttempts?: number;
  /** Delay first attempt until this epoch-ms. Defaults to "now". */
  availableAt?: number;
  url?: string;
  secret?: string;
}

/**
 * An opaque transaction handle. SQL stores expose {@link SqlTx} so callers can
 * run their own writes in the same transaction as the outbox insert, which is
 * what makes the outbox pattern atomic (no dual-write bug).
 */
export interface Tx {
  /** Underlying driver handle when available (e.g. a `pg` PoolClient). */
  readonly raw?: unknown;
}

/** A transaction handle that can run raw SQL (implemented by SQL stores). */
export interface SqlTx extends Tx {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/**
 * Anything that can run a parameterised query on an already-open transaction.
 * A `pg` `Client` / `PoolClient` satisfies this as-is, so you can enqueue inside
 * a transaction you opened yourself; ORMs need only a one-line wrapper.
 */
export interface SqlExecutor {
  query(text: string, params?: any[]): Promise<{ rows: any[] }>;
}

/** Aggregate counts, handy for dashboards and tests. */
export interface OutboxCounts {
  pending: number;
  delivered: number;
  dead: number;
}

/** How many rows a {@link Store.purge}-style maintenance sweep removed. */
export interface PurgeResult {
  /** Delivered outbox messages deleted. */
  outboxDeleted: number;
  /** Expired idempotency records deleted. */
  idempotencyDeleted: number;
}

/**
 * The single dependency durabolt needs. Implement this to back durabolt with
 * any database. Ships with an in-memory store and a Postgres store.
 */
export interface Store {
  /** Create the tables/indexes durabolt needs, if they do not already exist. */
  migrate(): Promise<void>;
  /** Release any pooled resources. */
  close(): Promise<void>;

  // ---- idempotency ----
  /**
   * Atomically reserve `key`. Returns the current state of the key.
   *
   * `staleAfterMs`, when provided, makes a `pending` reservation reclaimable if
   * it has not been touched (created or heart-beaten) within that window — this
   * is how a crashed holder is recovered instead of blocking the key for the
   * full result TTL. Pass `undefined` to disable reclaim (a pending key then
   * stays pending until it expires).
   */
  idempotencyBegin(
    key: string,
    ttlMs: number | null,
    staleAfterMs?: number,
  ): Promise<IdempotencyBeginResult>;
  /**
   * Mark `key` completed and persist its response. The TTL counts from
   * completion. With a `token`, only the reservation it identifies is updated.
   */
  idempotencyComplete(key: string, response: unknown, token?: number): Promise<void>;
  /**
   * Remove `key` so the operation can be retried after a failure. With a
   * `token`, only the reservation it identifies is removed.
   */
  idempotencyFail(key: string, token?: number): Promise<void>;
  /**
   * Keep a `pending` reservation alive while its operation is still running, so
   * a long call is not mistaken for a crashed holder and reclaimed. No-op if the
   * key is not currently pending.
   */
  idempotencyHeartbeat(key: string, token?: number): Promise<void>;
  /** Read the raw record (used for polling concurrent duplicates). */
  idempotencyGet(key: string): Promise<IdempotencyRecord | null>;

  // ---- outbox ----
  /** Run `fn` inside a database transaction. */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Insert a message. Pass `tx` to enqueue atomically with your own writes. */
  outboxEnqueue(message: NewOutboxMessage, tx?: Tx | SqlExecutor): Promise<OutboxMessage>;
  /**
   * Atomically lease up to `limit` due messages, hiding them from other
   * workers for `leaseMs`. Crash-safe: an unfinished lease expires and the
   * message becomes claimable again (at-least-once delivery). The returned
   * `availableAt` is the lease expiry, and doubles as the lease's identity.
   */
  outboxClaim(limit: number, now: number, leaseMs: number): Promise<OutboxMessage[]>;
  /** Mark a message successfully delivered. */
  outboxMarkDelivered(id: string): Promise<void>;
  /**
   * Bump attempts and schedule the next retry. Must never revive a message that
   * is no longer pending; with `lease` (the claimed `availableAt`), it must also
   * be a no-op if another worker has since claimed the message.
   */
  outboxReschedule(
    id: string,
    attempts: number,
    availableAt: number,
    error: string,
    lease?: number,
  ): Promise<void>;
  /** Move a pending message to the dead-letter state. `lease` as above. */
  outboxMarkDead(id: string, attempts: number, error: string, lease?: number): Promise<void>;
  /** Read a single message (inspection/tests). */
  outboxGet(id: string): Promise<OutboxMessage | null>;
  /** Aggregate counts by status. */
  outboxCounts(): Promise<OutboxCounts>;

  // ---- optional capabilities (both built-in stores implement these) ----
  /** List messages, most recently updated first. Powers {@link Outbox.deadLetters}. */
  outboxList?(options?: OutboxListOptions): Promise<OutboxMessage[]>;
  /**
   * Return dead-lettered messages to `pending` with a fresh retry budget, due
   * immediately. Limited to `ids` when given, otherwise all. Returns the count.
   */
  outboxRedrive?(ids?: string[]): Promise<number>;
  /**
   * Call `onReady` whenever new messages may be waiting, so workers can react
   * without waiting for the next poll. Best-effort: polling remains the safety
   * net. Resolves to an unsubscribe function, or null if notifications are off.
   */
  outboxSubscribe?(onReady: () => void): Promise<(() => Promise<void>) | null>;
}

/** Filter for {@link Store.outboxList}. */
export interface OutboxListOptions {
  status?: OutboxStatus;
  /** Max rows to return. Default 100. */
  limit?: number;
}
