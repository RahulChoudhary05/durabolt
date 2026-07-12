import { NoHandlerError } from "./errors.js";
import { backoff, sleep, type BackoffOptions } from "./retry.js";
import type { NewOutboxMessage, OutboxMessage, Store, Tx } from "./types.js";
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
  /** Called for any error thrown inside the background loop. */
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

  constructor(store: Store, options: OutboxOptions = {}) {
    this.store = store;
    this.opts = {
      batchSize: options.batchSize ?? 20,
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
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.store.transaction(fn);
  }

  /** Enqueue a message in its own transaction. */
  emit(
    topic: string,
    payload: unknown,
    options: Omit<NewOutboxMessage, "topic" | "payload"> = {},
  ): Promise<OutboxMessage> {
    return this.store.outboxEnqueue({ topic, payload, ...options });
  }

  /**
   * Enqueue a message inside an existing transaction `tx`. This is the atomic,
   * no-dual-write path: your writes and this insert commit or roll back together.
   */
  emitWithin(
    tx: Tx,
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

    for (const message of claimed) {
      try {
        await this.deliver(message);
        await this.store.outboxMarkDelivered(message.id);
        result.delivered++;
      } catch (error) {
        const attempts = message.attempts + 1;
        const reason = errorToString(error);
        if (attempts >= message.maxAttempts) {
          await this.store.outboxMarkDead(message.id, attempts, reason);
          result.dead++;
          this.opts.onDeadLetter?.(message, error);
        } else {
          const delay = backoff(attempts, this.opts.backoff);
          await this.store.outboxReschedule(
            message.id,
            attempts,
            clock() + delay,
            reason,
          );
          result.retried++;
        }
      }
    }

    return result;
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
    return this;
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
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
      this.scheduleNext(this.opts.pollIntervalMs);
    }
  }

  /** Stop the background loop and wait for the in-flight pass to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.looping) {
      await sleep(10);
    }
  }
}

function errorToString(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
