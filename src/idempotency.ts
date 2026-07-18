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
  /**
   * How long a `pending` reservation may go untouched before another caller may
   * reclaim it, in ms. This is what recovers a key whose holder crashed
   * mid-operation instead of blocking it for the full `ttlMs`. While `fn` runs,
   * `once` heartbeats the reservation so a legitimately slow call is never
   * reclaimed. Default 30_000. Pass `null` to disable reclaim entirely.
   */
  staleAfterMs?: number | null;
  /**
   * How often to heartbeat the pending reservation while `fn` runs, in ms.
   * Defaults to a third of `staleAfterMs` (min 1s). Ignored when reclaim is off.
   */
  heartbeatIntervalMs?: number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STALE_AFTER_MS = 30_000;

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
 * The result must be JSON-serialisable (it is persisted to the store). Note that
 * a resolved value of `undefined` is stored — and therefore replayed — as
 * `null`, since JSON has no `undefined`. Return an explicit value if the caller
 * distinguishes the two.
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
  const staleAfterMs =
    options.staleAfterMs === undefined ? DEFAULT_STALE_AFTER_MS : options.staleAfterMs;
  const heartbeatMs =
    options.heartbeatIntervalMs ??
    Math.max(1000, Math.floor((staleAfterMs ?? 0) / 3));

  const begin = await store.idempotencyBegin(key, ttlMs, staleAfterMs ?? undefined);

  if (begin.status === "completed") {
    return begin.response as T;
  }

  if (begin.status === "pending") {
    return waitForResult<T>(store, key, waitForPendingMs, pollIntervalMs);
  }

  // status === "new" — we own the key and must execute.
  const heartbeat = startHeartbeat(store, key, staleAfterMs, heartbeatMs);
  try {
    const result = await fn();
    await store.idempotencyComplete(key, result);
    return result;
  } catch (error) {
    // Release the key so a subsequent request can retry the failed operation.
    await store.idempotencyFail(key);
    throw error;
  } finally {
    heartbeat();
  }
}

/**
 * Periodically heartbeat a pending reservation while its operation runs. Returns
 * a stop function. Disabled when reclaim is off. Heartbeat failures are ignored
 * (a transient store error should not abort the user's operation).
 */
function startHeartbeat(
  store: Store,
  key: string,
  staleAfterMs: number | null,
  heartbeatMs: number,
): () => void {
  if (staleAfterMs === null || heartbeatMs <= 0) return () => undefined;
  const timer = setInterval(() => {
    void store.idempotencyHeartbeat(key).catch(() => undefined);
  }, heartbeatMs);
  // Never let the heartbeat keep the process alive on its own.
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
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
