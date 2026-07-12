import { IdempotencyConflictError } from "./errors.js";
import { sleep } from "./retry.js";
import type { Store } from "./types.js";
import { now } from "./util.js";

/** Options for {@link once}. */
export interface OnceOptions {
  /**
   * How long a stored result stays valid, in ms. After this, the same key may
   * execute again. Default 24h. Pass `null` to keep results forever.
   */
  ttlMs?: number | null;
  /**
   * When a concurrent request is already processing the same key, how long to
   * wait for it to finish before giving up, in ms. Default 10_000.
   */
  waitForPendingMs?: number;
  /** Poll interval while waiting on a concurrent duplicate, in ms. Default 50. */
  pollIntervalMs?: number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Run `fn` at most once for a given `key`.
 *
 * - First caller executes `fn`, and its resolved value is persisted.
 * - Later callers with the same key get the stored value back **without**
 *   re-running `fn` — this is what prevents duplicate charges, duplicate
 *   emails, and duplicate third-party calls on client retries.
 * - If `fn` throws, the key is released so the operation can be retried.
 * - Concurrent duplicates wait for the in-flight call and share its result.
 *
 * The result must be JSON-serialisable (it is persisted to the store).
 *
 * @example
 * ```ts
 * const charge = await once(store, `charge:${requestId}`, () =>
 *   stripe.charges.create({ amount, currency, source }),
 * );
 * ```
 */
export async function once<T>(
  store: Store,
  key: string,
  fn: () => Promise<T>,
  options: OnceOptions = {},
): Promise<T> {
  const ttlMs = options.ttlMs === undefined ? DEFAULT_TTL_MS : options.ttlMs;
  const waitForPendingMs = options.waitForPendingMs ?? 10_000;
  const pollIntervalMs = options.pollIntervalMs ?? 50;

  const begin = await store.idempotencyBegin(key, ttlMs);

  if (begin.status === "completed") {
    return begin.response as T;
  }

  if (begin.status === "pending") {
    return waitForResult<T>(store, key, waitForPendingMs, pollIntervalMs);
  }

  // status === "new" — we own the key and must execute.
  try {
    const result = await fn();
    await store.idempotencyComplete(key, result);
    return result;
  } catch (error) {
    // Release the key so a subsequent request can retry the failed operation.
    await store.idempotencyFail(key);
    throw error;
  }
}

/** Poll the store until a concurrently-executing duplicate resolves. */
async function waitForResult<T>(
  store: Store,
  key: string,
  waitForPendingMs: number,
  pollIntervalMs: number,
): Promise<T> {
  const deadline = now() + waitForPendingMs;
  for (;;) {
    const record = await store.idempotencyGet(key);
    if (record && record.status === "completed") {
      return record.response as T;
    }
    // The holder failed and released the key: fall through so the caller can
    // decide to retry by calling `once` again.
    if (!record) {
      throw new IdempotencyConflictError(key);
    }
    if (now() >= deadline) {
      throw new IdempotencyConflictError(key);
    }
    await sleep(pollIntervalMs);
  }
}
