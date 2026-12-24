import type {
  IdempotencyBeginResult,
  IdempotencyRecord,
  NewOutboxMessage,
  OutboxCounts,
  OutboxListOptions,
  OutboxMessage,
  PurgeResult,
  SqlExecutor,
  Store,
  Tx,
} from "../types.js";
import { generateId, jsonClone, now as defaultNow, PENDING_PURGE_GRACE_MS } from "../util.js";

interface MemoryTx extends Tx {
  readonly buffer: OutboxMessage[];
}

/**
 * A zero-dependency, in-process {@link Store}.
 *
 * Great for tests, local development, and single-process apps. It is **not**
 * durable across restarts and offers transactional atomicity only within this
 * process — use {@link PostgresStore} (import `durabolt/postgres`) in production
 * multi-instance deployments.
 */
export class MemoryStore implements Store {
  private readonly idem = new Map<string, IdempotencyRecord>();
  private readonly messages = new Map<string, OutboxMessage>();
  /** Undelivered subset of `messages`, so claiming never scans history. */
  private readonly pending = new Map<string, OutboxMessage>();
  private readonly listeners = new Set<() => void>();
  private readonly clock: () => number;

  constructor(options: { clock?: () => number } = {}) {
    this.clock = options.clock ?? defaultNow;
  }

  async migrate(): Promise<void> {
    /* nothing to create for an in-memory store */
  }

  async close(): Promise<void> {
    this.idem.clear();
    this.messages.clear();
    this.pending.clear();
    this.listeners.clear();
  }

  // ---- idempotency ----

  async idempotencyBegin(
    key: string,
    ttlMs: number | null,
    staleAfterMs?: number,
  ): Promise<IdempotencyBeginResult> {
    const ts = this.clock();
    const existing = this.idem.get(key);
    if (existing && !this.isReclaimable(existing, ts, staleAfterMs)) {
      if (existing.status === "completed") {
        return { status: "completed", response: jsonClone(existing.response) };
      }
      return { status: "pending" };
    }
    // No live record, expired, or an abandoned pending reservation — (re)claim it.
    // createdAt strictly increases per key, which makes it a fencing token.
    const createdAt = existing ? Math.max(ts, existing.createdAt + 1) : ts;
    this.idem.set(key, {
      key,
      status: "pending",
      response: null,
      createdAt,
      updatedAt: ts,
      expiresAt: ttlMs === null ? null : createdAt + ttlMs,
    });
    return { status: "new", token: createdAt };
  }

  async idempotencyComplete(key: string, response: unknown, token?: number): Promise<void> {
    const ts = this.clock();
    const existing = this.idem.get(key);
    if (!existing || (token !== undefined && existing.createdAt !== token)) return;
    existing.response = jsonClone(response) ?? null;
    existing.status = "completed";
    existing.updatedAt = ts;
    // The TTL is how long the *result* is valid, so it counts from completion.
    if (existing.expiresAt !== null) existing.expiresAt += ts - existing.createdAt;
  }

  async idempotencyFail(key: string, token?: number): Promise<void> {
    if (token !== undefined && this.idem.get(key)?.createdAt !== token) return;
    this.idem.delete(key);
  }

  async idempotencyHeartbeat(key: string, token?: number): Promise<void> {
    const record = this.idem.get(key);
    if (record?.status === "pending" && (token === undefined || record.createdAt === token)) {
      record.updatedAt = this.clock();
    }
  }

  async idempotencyGet(key: string): Promise<IdempotencyRecord | null> {
    const ts = this.clock();
    const record = this.idem.get(key);
    // An operation still in flight is never "expired", however short its TTL.
    if (!record || (record.status === "completed" && this.isExpired(record, ts))) return null;
    return { ...record, response: jsonClone(record.response) };
  }

  private isExpired(record: IdempotencyRecord, ts: number): boolean {
    return record.expiresAt !== null && record.expiresAt <= ts;
  }

  /**
   * Whether `record` may be replaced by a new reservation. A pending record with
   * a stale window is judged by its heartbeat alone: its TTL limits how long the
   * *result* lives, and must not let a duplicate start while it is still running.
   */
  private isReclaimable(
    record: IdempotencyRecord,
    ts: number,
    staleAfterMs: number | undefined,
  ): boolean {
    if (record.status === "pending" && staleAfterMs !== undefined) {
      return record.updatedAt + staleAfterMs <= ts;
    }
    return this.isExpired(record, ts);
  }

  // ---- outbox ----

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tx: MemoryTx = { buffer: [] };
    const result = await fn(tx);
    // Commit: only if the callback resolved without throwing.
    for (const message of tx.buffer) this.insert(message);
    if (tx.buffer.length > 0) this.notify();
    return result;
  }

  private insert(message: OutboxMessage): void {
    if (this.messages.has(message.id)) return; // same semantics as ON CONFLICT DO NOTHING
    this.messages.set(message.id, message);
    this.pending.set(message.id, message);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  async outboxEnqueue(message: NewOutboxMessage, tx?: Tx | SqlExecutor): Promise<OutboxMessage> {
    const ts = this.clock();
    const buffer = (tx as MemoryTx | undefined)?.buffer;
    if (message.id !== undefined) {
      const existing =
        this.messages.get(message.id) ?? buffer?.find((m) => m.id === message.id);
      if (existing) return this.clone(existing);
    }
    const record: OutboxMessage = {
      id: message.id ?? generateId(),
      topic: message.topic,
      payload: jsonClone(message.payload) ?? null,
      headers: message.headers ? { ...message.headers } : {},
      status: "pending",
      attempts: 0,
      maxAttempts: message.maxAttempts ?? 10,
      availableAt: message.availableAt ?? ts,
      createdAt: ts,
      updatedAt: ts,
      lastError: null,
      url: message.url ?? null,
      secret: message.secret ?? null,
    };

    if (buffer) {
      buffer.push(record);
    } else {
      this.insert(record);
      this.notify();
    }
    return this.clone(record);
  }

  async outboxClaim(limit: number, now: number, leaseMs: number): Promise<OutboxMessage[]> {
    const due = [...this.pending.values()]
      .filter((m) => m.availableAt <= now)
      .sort((a, b) => a.availableAt - b.availableAt)
      .slice(0, limit);

    const claimed: OutboxMessage[] = [];
    for (const message of due) {
      // Lease: hide from other pollers until the lease expires.
      message.availableAt = now + leaseMs;
      message.updatedAt = now;
      claimed.push(this.clone(message));
    }
    return claimed;
  }

  async outboxMarkDelivered(id: string): Promise<void> {
    const message = this.messages.get(id);
    if (!message) return;
    message.status = "delivered";
    this.pending.delete(id);
    message.updatedAt = this.clock();
  }

  async outboxReschedule(
    id: string,
    attempts: number,
    availableAt: number,
    error: string,
    lease?: number,
  ): Promise<void> {
    const message = this.pending.get(id);
    if (!message || (lease !== undefined && message.availableAt !== lease)) return;
    message.attempts = attempts;
    message.availableAt = availableAt;
    message.lastError = error;
    message.updatedAt = this.clock();
  }

  async outboxMarkDead(id: string, attempts: number, error: string, lease?: number): Promise<void> {
    const message = this.pending.get(id);
    if (!message || (lease !== undefined && message.availableAt !== lease)) return;
    this.pending.delete(id);
    message.status = "dead";
    message.attempts = attempts;
    message.lastError = error;
    message.updatedAt = this.clock();
  }

  async outboxGet(id: string): Promise<OutboxMessage | null> {
    const message = this.messages.get(id);
    return message ? this.clone(message) : null;
  }

  async outboxCounts(): Promise<OutboxCounts> {
    const counts: OutboxCounts = { pending: 0, delivered: 0, dead: 0 };
    for (const message of this.messages.values()) counts[message.status]++;
    return counts;
  }

  async outboxList(options: OutboxListOptions = {}): Promise<OutboxMessage[]> {
    return [...this.messages.values()]
      .filter((m) => options.status === undefined || m.status === options.status)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, options.limit ?? 100)
      .map((m) => this.clone(m));
  }

  async outboxRedrive(ids?: string[]): Promise<number> {
    const ts = this.clock();
    let count = 0;
    for (const message of ids ? ids.map((id) => this.messages.get(id)) : this.messages.values()) {
      if (message?.status !== "dead") continue;
      message.status = "pending";
      message.attempts = 0;
      message.availableAt = ts;
      message.updatedAt = ts;
      this.pending.set(message.id, message);
      count++;
    }
    if (count > 0) this.notify();
    return count;
  }

  async outboxSubscribe(onReady: () => void): Promise<() => Promise<void>> {
    this.listeners.add(onReady);
    return async () => {
      this.listeners.delete(onReady);
    };
  }

  /**
   * Delete old rows so the store does not grow unbounded. Removes delivered
   * outbox messages older than `deliveredOlderThanMs` and expired idempotency
   * records. Returns how many rows of each kind were removed. Run periodically
   * (e.g. from a cron) in long-lived deployments.
   */
  async purge(
    options: { deliveredOlderThanMs?: number; expiredIdempotency?: boolean } = {},
  ): Promise<PurgeResult> {
    const ts = this.clock();
    const result: PurgeResult = { outboxDeleted: 0, idempotencyDeleted: 0 };

    const cutoff = options.deliveredOlderThanMs;
    if (cutoff !== undefined) {
      for (const [id, message] of this.messages) {
        if (message.status === "delivered" && message.updatedAt <= ts - cutoff) {
          this.messages.delete(id);
          result.outboxDeleted++;
        }
      }
    }

    if (options.expiredIdempotency !== false) {
      for (const [key, record] of this.idem) {
        // Leave a recently heart-beaten reservation alone: it is still running.
        if (
          this.isExpired(record, ts) &&
          (record.status === "completed" || record.updatedAt <= ts - PENDING_PURGE_GRACE_MS)
        ) {
          this.idem.delete(key);
          result.idempotencyDeleted++;
        }
      }
    }

    return result;
  }

  private clone(message: OutboxMessage): OutboxMessage {
    return { ...message, payload: jsonClone(message.payload), headers: { ...message.headers } };
  }
}
