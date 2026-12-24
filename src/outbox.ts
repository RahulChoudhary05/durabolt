import { DeliveryError, DuraboltError, NoHandlerError, PermanentError } from "./errors.js";
import { backoff, sleep, type BackoffOptions } from "./retry.js";
import type { NewOutboxMessage, OutboxMessage, SqlExecutor, Store, Tx } from "./types.js";
import { now as defaultNow } from "./util.js";
import { deliverWebhook } from "./webhooks.js";

/** A handler invoked for a delivered in-process message on a given topic. */
export type OutboxHandler = (
  payload: unknown,
  message: OutboxMessage,
) => void | Promise<void>;

/** Summary of a single processing pass. */
export interface ProcessResult {
  claimed: number;
  delivered: number;
  retried: number;
  dead: number;
}

/** Options for the {@link Outbox}. */
export interface OutboxOptions {
  /** Max messages leased per pass. Default 20. */
  batchSize?: number;
  /**
   * How many messages of a batch are delivered in parallel, so one slow endpoint
   * does not hold up the rest. Default 10. Set 1 to deliver strictly one at a time.
   */
  concurrency?: number;
  /** Delay between polls when running the background loop, in ms. Default 1000. */
  pollIntervalMs?: number;
  /**
   * How long a claimed message is hidden from other workers, in ms. If a worker
   * crashes mid-delivery, the lease expires and the message is retried
   * elsewhere. Default 30_000.
   */
  leaseMs?: number;
  /** Backoff schedule applied between failed attempts. */
  backoff?: BackoffOptions;
  /** Per-attempt timeout for webhook HTTP delivery, in ms. Default 10_000. */
  httpTimeoutMs?: number;
  /** Injectable fetch (for tests / custom agents). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Called when a message exhausts its retries and is dead-lettered. */
  onDeadLetter?: (message: OutboxMessage, error: unknown) => void;
  /**
   * Called for errors outside message delivery itself: a store that cannot be
   * reached, or an `onDeadLetter` hook that throws.
   */
  onError?: (error: unknown) => void;
  /** Injectable clock (for tests). */
  clock?: () => number;
}

/**
 * A durable, transactional outbox.
 *
 * Enqueue a message inside the same database transaction as your business
 * writes ({@link Outbox.emitWithin}) and it is guaranteed to be delivered
 * at-least-once, even if the process crashes right after commit. This removes
 * the classic "dual-write" bug where your row is saved but the event never
 * fires (or vice-versa).
 */
export class Outbox {
  private readonly store: Store;
  private readonly handlers = new Map<string, OutboxHandler>();
  private readonly opts: Required<Omit<OutboxOptions, "onDeadLetter" | "onError" | "backoff" | "fetchImpl">> & {
    backoff: BackoffOptions;
    fetchImpl?: typeof fetch;
    onDeadLetter?: (message: OutboxMessage, error: unknown) => void;
    onError?: (error: unknown) => void;
  };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private looping = false;
  private stopped = true;
  /** A wake-up arrived mid-pass: run again instead of waiting for the next poll. */
  private rerun = false;
  private subscription: Promise<(() => Promise<void>) | null> | null = null;

  constructor(store: Store, options: OutboxOptions = {}) {
    this.store = store;
    this.opts = {
      batchSize: options.batchSize ?? 20,
      concurrency: Math.max(1, options.concurrency ?? 10),
      pollIntervalMs: options.pollIntervalMs ?? 1000,
      leaseMs: options.leaseMs ?? 30_000,
      httpTimeoutMs: options.httpTimeoutMs ?? 10_000,
      clock: options.clock ?? defaultNow,
      backoff: options.backoff ?? {},
      fetchImpl: options.fetchImpl,
      onDeadLetter: options.onDeadLetter,
      onError: options.onError,
    };
  }

  /** Register a handler for an in-process topic. */
  on(topic: string, handler: OutboxHandler): this {
    this.handlers.set(topic, handler);
    return this;
  }

  /** Run a block inside a database transaction. */
  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const result = await this.store.transaction(fn);
    this.wake();
    return result;
  }

  /** Enqueue a message in its own transaction. */
  async emit(
    topic: string,
    payload: unknown,
    options: Omit<NewOutboxMessage, "topic" | "payload"> = {},
  ): Promise<OutboxMessage> {
    const message = await this.store.outboxEnqueue({ topic, payload, ...options });
    this.wake();
    return message;
  }

  /**
   * Enqueue a message inside an existing transaction `tx`. This is the atomic,
   * no-dual-write path: your writes and this insert commit or roll back together.
   *
   * `tx` is the handle from {@link Outbox.transaction}, or any open transaction
   * of your own that can run parameterised SQL, such as a `pg` `PoolClient`.
   */
  emitWithin(
    tx: Tx | SqlExecutor,
    topic: string,
    payload: unknown,
    options: Omit<NewOutboxMessage, "topic" | "payload"> = {},
  ): Promise<OutboxMessage> {
    return this.store.outboxEnqueue({ topic, payload, ...options }, tx);
  }

  /**
   * Process one batch of due messages and return a summary. Ideal for
   * serverless/cron: call it on a schedule instead of running a loop.
   */
  async processOnce(): Promise<ProcessResult> {
    const clock = this.opts.clock;
    const claimed = await this.store.outboxClaim(
      this.opts.batchSize,
      clock(),
      this.opts.leaseMs,
    );

    const result: ProcessResult = {
      claimed: claimed.length,
      delivered: 0,
      retried: 0,
      dead: 0,
    };

    let storeError: { error: unknown } | undefined;
    const queue = claimed.values();
    const worker = async () => {
      for (const message of queue) {
        // The lease ran out while this message waited its turn: another worker may
        // already have it, so delivering now would be a duplicate.
        if (clock() >= message.availableAt) continue;
        try {
          result[await this.process(message)]++;
        } catch (error) {
          // Outcome not recorded; the lease expires and the message is retried.
          storeError ??= { error };
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(this.opts.concurrency, claimed.length) }, worker),
    );

    if (storeError) throw storeError.error;
    return result;
  }

  /** Deliver one message and record the outcome. Rejects only on store errors. */
  private async process(message: OutboxMessage): Promise<"delivered" | "retried" | "dead"> {
    let failure: unknown;
    try {
      await this.deliver(message);
      failure = undefined;
    } catch (error) {
      failure = error ?? new DuraboltError("Handler rejected without a reason.");
    }
    if (failure === undefined) {
      await this.store.outboxMarkDelivered(message.id);
      return "delivered";
    }

    const attempts = message.attempts + 1;
    const reason = errorToString(failure);
    if (attempts >= message.maxAttempts || isPermanent(failure)) {
      await this.store.outboxMarkDead(message.id, attempts, reason, message.availableAt);
      try {
        this.opts.onDeadLetter?.(message, failure);
      } catch (error) {
        this.opts.onError?.(error);
      }
      return "dead";
    }

    const requested = failure instanceof DeliveryError ? (failure.retryAfterMs ?? 0) : 0;
    const delay = Math.max(
      backoff(attempts, this.opts.backoff),
      Math.min(requested, this.opts.backoff.maxMs ?? MAX_RETRY_AFTER_MS),
    );
    await this.store.outboxReschedule(
      message.id,
      attempts,
      this.opts.clock() + delay,
      reason,
      message.availableAt,
    );
    return "retried";
  }

  /** List dead-lettered messages, most recent first. Default limit 100. */
  async deadLetters(limit?: number): Promise<OutboxMessage[]> {
    if (!this.store.outboxList) throw unsupported("outboxList");
    return this.store.outboxList({ status: "dead", limit });
  }

  /**
   * Send dead-lettered messages back for delivery with a fresh retry budget.
   * Pass ids to replay specific messages, or nothing to replay all of them.
   * Returns how many were re-queued.
   */
  async redrive(ids?: string | string[]): Promise<number> {
    if (!this.store.outboxRedrive) throw unsupported("outboxRedrive");
    const count = await this.store.outboxRedrive(typeof ids === "string" ? [ids] : ids);
    if (count > 0) this.wake();
    return count;
  }

  /** Deliver a single message: HTTP webhook if `url` is set, else topic handler. */
  private async deliver(message: OutboxMessage): Promise<void> {
    if (message.url) {
      await deliverWebhook(message, {
        fetchImpl: this.opts.fetchImpl,
        timeoutMs: this.opts.httpTimeoutMs,
      });
      return;
    }
    const handler = this.handlers.get(message.topic);
    if (!handler) throw new NoHandlerError(message.topic);
    await handler(message.payload, message);
  }

  /** Start the background polling loop. Returns immediately. */
  start(): this {
    if (!this.stopped) return this;
    this.stopped = false;
    this.scheduleNext(0);
    // React to new messages immediately where the store can announce them.
    // Purely an accelerator: polling carries on regardless.
    this.subscription =
      this.store.outboxSubscribe?.(() => this.wake()).catch((error) => {
        this.opts.onError?.(error);
        return null;
      }) ?? null;
    return this;
  }

  /**
   * Check for messages now rather than at the next poll. Called automatically
   * after `emit()` and `transaction()`; useful after committing a transaction of
   * your own. Does nothing unless the background loop is running.
   */
  wake(): void {
    if (this.stopped) return;
    if (this.looping) this.rerun = true;
    else this.scheduleNext(0);
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
    // Do not keep the event loop alive solely for polling.
    if (typeof this.timer === "object" && this.timer && "unref" in this.timer) {
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  private async tick(): Promise<void> {
    if (this.looping || this.stopped) return;
    this.looping = true;
    this.rerun = false;
    try {
      let result = await this.processOnce();
      // Drain quickly while there is a full batch of work waiting.
      while (!this.stopped && result.claimed >= this.opts.batchSize) {
        result = await this.processOnce();
      }
    } catch (error) {
      this.opts.onError?.(error);
    } finally {
      this.looping = false;
      this.scheduleNext(this.rerun ? 0 : this.opts.pollIntervalMs);
    }
  }

  /** Stop the background loop and wait for the in-flight pass to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const unsubscribe = await this.subscription;
    this.subscription = null;
    await unsubscribe?.();
    while (this.looping) {
      await sleep(10);
    }
  }
}

/** Ceiling on a receiver's `Retry-After` when no `backoff.maxMs` is set. */
const MAX_RETRY_AFTER_MS = 3_600_000;

/** Failures no retry can fix: told so by the handler, or by HTTP 410 Gone. */
function isPermanent(error: unknown): boolean {
  return (
    error instanceof PermanentError || (error instanceof DeliveryError && error.status === 410)
  );
}

function unsupported(method: string): DuraboltError {
  return new DuraboltError(`This store does not implement the optional \`${method}\` method.`);
}

function errorToString(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
