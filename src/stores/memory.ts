import type {
  IdempotencyBeginResult,
  IdempotencyRecord,
  NewOutboxMessage,
  OutboxCounts,
  OutboxMessage,
  PurgeResult,
  Store,
  Tx,
} from "../types.js";
import { generateId, jsonClone, now as defaultNow } from "../util.js";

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
  }

  // ---- idempotency ----

  async idempotencyBegin(
    key: string,
    ttlMs: number | null,
    staleAfterMs?: number,
  ): Promise<IdempotencyBeginResult> {
    const ts = this.clock();
    const existing = this.idem.get(key);
    if (existing && !this.isExpired(existing, ts) && !this.isStalePending(existing, ts, staleAfterMs)) {
      if (existing.status === "completed") {
        return { status: "completed", response: jsonClone(existing.response) };
      }
      return { status: "pending" };
    }
    // No live record, expired, or an abandoned pending reservation — (re)claim it.
    this.idem.set(key, {
      key,
      status: "pending",
      response: null,
      createdAt: ts,
      updatedAt: ts,
      expiresAt: ttlMs === null ? null : ts + ttlMs,
    });
    return { status: "new" };
  }

  async idempotencyComplete(key: string, response: unknown): Promise<void> {
    const ts = this.clock();
    const existing = this.idem.get(key);
    const expiresAt = existing?.expiresAt ?? null;
    this.idem.set(key, {
      key,
      status: "completed",
      response: jsonClone(response) ?? null,
      createdAt: existing?.createdAt ?? ts,
      updatedAt: ts,
      expiresAt,
    });
  }

  async idempotencyFail(key: string): Promise<void> {
    this.idem.delete(key);
  }

  async idempotencyHeartbeat(key: string): Promise<void> {
    const record = this.idem.get(key);
    if (record && record.status === "pending") {
      record.updatedAt = this.clock();
    }
  }

  async idempotencyGet(key: string): Promise<IdempotencyRecord | null> {
    const ts = this.clock();
    const record = this.idem.get(key);
    if (!record || this.isExpired(record, ts)) return null;
    return { ...record, response: jsonClone(record.response) };
  }

  private isExpired(record: IdempotencyRecord, ts: number): boolean {
    return record.expiresAt !== null && record.expiresAt <= ts;
  }

  /** A pending reservation is abandoned if untouched within the stale window. */
  private isStalePending(
    record: IdempotencyRecord,
    ts: number,
    staleAfterMs: number | undefined,
  ): boolean {
    return (
      staleAfterMs !== undefined &&
      record.status === "pending" &&
      record.updatedAt + staleAfterMs <= ts
    );
  }

  // ---- outbox ----

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tx: MemoryTx = { buffer: [] };
    const result = await fn(tx);
    // Commit: only if the callback resolved without throwing.
    for (const message of tx.buffer) {
      this.messages.set(message.id, message);
    }
    return result;
  }

  async outboxEnqueue(message: NewOutboxMessage, tx?: Tx): Promise<OutboxMessage> {
    const ts = this.clock();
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

    const buffer = (tx as MemoryTx | undefined)?.buffer;
    if (buffer) {
      buffer.push(record);
    } else {
      this.messages.set(record.id, record);
    }
    return this.clone(record);
  }

  async outboxClaim(limit: number, now: number, leaseMs: number): Promise<OutboxMessage[]> {
    const due = [...this.messages.values()]
      .filter((m) => m.status === "pending" && m.availableAt <= now)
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
    message.updatedAt = this.clock();
  }

  async outboxReschedule(
    id: string,
    attempts: number,
    availableAt: number,
    error: string,
  ): Promise<void> {
    const message = this.messages.get(id);
    if (!message) return;
    message.attempts = attempts;
    message.availableAt = availableAt;
    message.lastError = error;
    message.status = "pending";
    message.updatedAt = this.clock();
  }

  async outboxMarkDead(id: string, attempts: number, error: string): Promise<void> {
    const message = this.messages.get(id);
    if (!message) return;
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
        if (this.isExpired(record, ts)) {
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
