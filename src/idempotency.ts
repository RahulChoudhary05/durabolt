import { IdempotencyConflictError, ResultPersistenceError } from "./errors.js";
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
  /**
   * Initial poll interval while waiting on a duplicate running in *another*
   * process, in ms. Backs off up to 10x this value. Default 50. Duplicates in
   * the same process share the in-flight call directly, without polling.
   */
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
   * Defaults to a third of `staleAfterMs`. Ignored when reclaim is off.
   */
  heartbeatIntervalMs?: number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_STALE_AFTER_MS = 30_000;

/** Three beats per stale window, so one lost heartbeat never costs the key. */
export function defaultHeartbeatMs(staleAfterMs: number | null): number {
  return Math.max(10, Math.floor((staleAfterMs ?? 0) / 3));
}

/**
 * Run `fn` at most once for a given `key`.
 *
 * - First caller executes `fn`, and its resolved value is persisted.
 * - Later callers with the same key get the stored value back **without**
 *   re-running `fn` — this is what prevents duplicate charges, duplicate
 *   emails, and duplicate third-party calls on client retries.
 * - If `fn` throws, the key is released so the operation can be retried.
 * - If `fn` succeeds but its result cannot be saved, the key is **not** released
 *   and {@link ResultPersistenceError} is thrown: the side-effect has happened.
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
    options.heartbeatIntervalMs ?? defaultHeartbeatMs(staleAfterMs);

  const begin = await store.idempotencyBegin(key, ttlMs, staleAfterMs ?? undefined);

  if (begin.status === "completed") {
    return begin.response as T;
  }

  if (begin.status === "pending") {
    const deadline = now() + waitForPendingMs;
    const local = inflight.get(store)?.get(key);
    if (local) await settleWithin(local, waitForPendingMs);
    return waitForResult<T>(store, key, deadline, pollIntervalMs);
  }

  // status === "new" — we own the key and must execute.
  const execution = execute(store, key, begin.token, fn, staleAfterMs, heartbeatMs);
  const settled = execution.then(
    () => undefined,
    () => undefined,
  );
  let keys = inflight.get(store);
  if (!keys) inflight.set(store, (keys = new Map()));
  keys.set(key, settled);
  try {
    return await execution;
  } finally {
    if (keys.get(key) === settled) keys.delete(key);
  }
}

/** Calls running in this process, so local duplicates can wait without polling. */
const inflight = new WeakMap<Store, Map<string, Promise<void>>>();

async function execute<T>(
  store: Store,
  key: string,
  token: number | undefined,
  fn: () => Promise<T>,
  staleAfterMs: number | null,
  heartbeatMs: number,
): Promise<T> {
  const stopHeartbeat = startHeartbeat(store, key, token, staleAfterMs, heartbeatMs);
  try {
    let result: T;
    try {
      result = await fn();
    } catch (error) {
      // Release the key so a subsequent request can retry the failed operation.
      // If even that fails, the reservation goes stale by itself; what the caller
      // needs to see is the original error.
      await store.idempotencyFail(key, token).catch(() => undefined);
      throw error;
    }
    try {
      await persistResult(store, key, result, token);
    } catch (error) {
      throw new ResultPersistenceError(key, result, error);
    }
    return result;
  } finally {
    stopHeartbeat();
  }
}

/**
 * Save the result of an operation that already happened, riding out brief store
 * outages: losing it would let a retry repeat the side-effect.
 */
export async function persistResult(
  store: Store,
  key: string,
  result: unknown,
  token: number | undefined,
): Promise<void> {
  for (const delayMs of [100, 400, 1500]) {
    try {
      return await store.idempotencyComplete(key, result, token);
    } catch {
      await sleep(delayMs);
    }
  }
  await store.idempotencyComplete(key, result, token);
}

/**
 * Periodically heartbeat a pending reservation while its operation runs. Returns
 * a stop function. Disabled when reclaim is off. Heartbeat failures are ignored
 * (a transient store error should not abort the user's operation).
 */
export function startHeartbeat(
  store: Store,
  key: string,
  token: number | undefined,
  staleAfterMs: number | null,
  heartbeatMs: number,
): () => void {
  if (staleAfterMs === null || heartbeatMs <= 0) return () => undefined;
  const timer = setInterval(() => {
    void store.idempotencyHeartbeat(key, token).catch(() => undefined);
  }, heartbeatMs);
  // Never let the heartbeat keep the process alive on its own.
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

/** Resolve when `promise` does, or after `ms` at the latest. */
export async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/** Poll the store until a concurrently-executing duplicate resolves. */
async function waitForResult<T>(
  store: Store,
  key: string,
  deadline: number,
  pollIntervalMs: number,
): Promise<T> {
  let delayMs = pollIntervalMs;
  for (;;) {
    const record = await store.idempotencyGet(key);
    if (record?.status === "completed") return record.response as T;
    const remaining = deadline - now();
    // No record: the holder failed and released the key. Let the caller decide
    // whether to retry by calling `once` again.
    if (!record || remaining <= 0) throw new IdempotencyConflictError(key);
    await sleep(Math.min(delayMs, remaining));
    delayMs = Math.min(delayMs * 1.5, pollIntervalMs * 10);
  }
}
