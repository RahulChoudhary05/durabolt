/**
 * Framework-independent half of the HTTP adapters: reserving a key for a
 * request, and storing / restoring the exact response bytes.
 */
import { createHash } from "node:crypto";
import {
  DEFAULT_STALE_AFTER_MS,
  defaultHeartbeatMs,
  persistResult,
  settleWithin,
  startHeartbeat,
} from "./idempotency.js";
import { sleep } from "./retry.js";
import type { Store } from "./types.js";
import { now } from "./util.js";
import {
  readHeader,
  SIGNATURE_HEADER,
  verify,
  verifyStandardWebhook,
  type HeadersLike,
} from "./webhooks.js";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
/** Longest accepted key. Bounds what a client can make us store and index. */
const MAX_KEY_LENGTH = 255;
/** Never hold a finished response back longer than this if the store hangs. */
const PERSIST_TIMEOUT_MS = 5_000;

/** Response headers that are stored and replayed along with the body. */
const REPLAYED_HEADERS = [
  "content-type",
  "content-encoding",
  "content-language",
  "content-disposition",
  "location",
  "link",
  "vary",
];

/** Options shared by the Express and Web adapters. */
export interface HttpIdempotencyOptions {
  /** Request header carrying the idempotency key. Default `Idempotency-Key`. */
  header?: string;
  /** Reject requests without a key with HTTP 400. Default false (they pass through). */
  required?: boolean;
  /** How long a cached response stays valid, in ms. Default 24h. */
  ttlMs?: number | null;
  /** Prefix for stored keys. Default `http:`. */
  keyPrefix?: string;
  /** How long to wait for a concurrent duplicate to finish, in ms. Default 10_000. */
  waitForPendingMs?: number;
  /** Initial poll interval while waiting, in ms (backs off up to 10x). Default 50. */
  pollIntervalMs?: number;
  /**
   * How long a reservation may go without a heartbeat before it counts as
   * abandoned by a crashed process and may be taken over, in ms. The reservation
   * is heart-beaten while the handler runs, so slow handlers are safe. Default
   * 30_000. Pass `null` to keep an abandoned key reserved until `ttlMs`.
   */
  staleAfterMs?: number | null;
  /** Called when a response could not be saved, so a retry could run again. */
  onError?: (error: unknown) => void;
}

/** What is persisted per key. Records written before 0.1.6 have only `status` and `body`. */
export interface StoredResponse {
  status: number;
  /** Encoded body when `encoding` is set; otherwise a JSON value (pre-0.1.6). */
  body: unknown;
  encoding?: "utf8" | "base64";
  headers?: Record<string, string>;
  fingerprint?: string;
}

/** An error the adapter answers with itself, without running the handler. */
export interface Rejection {
  status: 400 | 409 | 422;
  error: string;
  message: string;
}

export type Reservation =
  | { kind: "run"; settle(response: StoredResponse): Promise<void>; abandon(): void; release(): Promise<void> }
  | { kind: "replay"; response: StoredResponse }
  | { kind: "reject"; rejection: Rejection };

/** Check the key itself. Returns a rejection, or null when it is usable. */
export function checkKey(key: string | undefined, options: HttpIdempotencyOptions): Rejection | null {
  const header = options.header ?? "Idempotency-Key";
  if (!key) {
    return options.required
      ? { status: 400, error: "idempotency_key_missing", message: `The ${header} header is required.` }
      : null;
  }
  if (key.length > MAX_KEY_LENGTH) {
    return {
      status: 400,
      error: "idempotency_key_invalid",
      message: `The ${header} header must be at most ${MAX_KEY_LENGTH} characters.`,
    };
  }
  return null;
}

/** Reserve `scope` + `key`, or find out how a duplicate should be answered. */
export async function reserve(
  store: Store,
  scope: string,
  key: string,
  fingerprint: string | undefined,
  options: HttpIdempotencyOptions,
): Promise<Reservation> {
  const storeKey = `${options.keyPrefix ?? "http:"}${scope}:${key}`;
  const ttlMs = options.ttlMs === undefined ? DEFAULT_TTL_MS : options.ttlMs;
  const staleAfterMs =
    options.staleAfterMs === undefined ? DEFAULT_STALE_AFTER_MS : options.staleAfterMs;

  const begin = await store.idempotencyBegin(storeKey, ttlMs, staleAfterMs ?? undefined);

  if (begin.status === "new") {
    const stop = startHeartbeat(
      store,
      storeKey,
      begin.token,
      staleAfterMs,
      defaultHeartbeatMs(staleAfterMs),
    );
    const release = async () => {
      stop();
      // On failure the reservation simply goes stale.
      await store.idempotencyFail(storeKey, begin.token).catch(() => undefined);
    };
    return {
      kind: "run",
      abandon: stop,
      release,
      async settle(response) {
        // A server error means the operation failed: let the client retry it.
        if (response.status >= 500) return release();
        const saved = persistResult(store, storeKey, { ...response, fingerprint }, begin.token)
          .catch((error) => options.onError?.(error))
          .finally(stop);
        await settleWithin(saved, PERSIST_TIMEOUT_MS);
      },
    };
  }

  let stored: StoredResponse | null;
  if (begin.status === "completed") {
    stored = begin.response as StoredResponse;
  } else {
    stored = await waitForCompleted(store, storeKey, options);
  }
  if (!stored) {
    return {
      kind: "reject",
      rejection: {
        status: 409,
        error: "conflict",
        message: "A request with this Idempotency-Key is still being processed.",
      },
    };
  }
  if (fingerprint && stored.fingerprint && fingerprint !== stored.fingerprint) {
    return {
      kind: "reject",
      rejection: {
        status: 422,
        error: "idempotency_key_reused",
        message: "This Idempotency-Key was already used with a different request body.",
      },
    };
  }
  return { kind: "replay", response: stored };
}

async function waitForCompleted(
  store: Store,
  storeKey: string,
  options: HttpIdempotencyOptions,
): Promise<StoredResponse | null> {
  const pollMs = options.pollIntervalMs ?? 50;
  const deadline = now() + (options.waitForPendingMs ?? 10_000);
  let delayMs = pollMs;
  for (;;) {
    const record = await store.idempotencyGet(storeKey);
    if (record?.status === "completed") return record.response as StoredResponse;
    const remaining = deadline - now();
    if (!record || remaining <= 0) return null;
    await sleep(Math.min(delayMs, remaining));
    delayMs = Math.min(delayMs * 1.5, pollMs * 10);
  }
}

/** SHA-256 of a request payload, or undefined when there is nothing to hash. */
export function hashPayload(payload: unknown): string | undefined {
  if (payload === undefined || payload === null) return undefined;
  const data =
    typeof payload === "string" || payload instanceof Uint8Array
      ? payload
      : JSON.stringify(payload);
  return data === undefined ? undefined : createHash("sha256").update(data).digest("hex");
}

/** Capture a response for storage. Bytes survive exactly, whatever their type. */
export function encodeResponse(
  status: number,
  body: Buffer,
  getHeader: (name: string) => string | undefined,
): StoredResponse {
  const headers: Record<string, string> = {};
  for (const name of REPLAYED_HEADERS) {
    const value = getHeader(name);
    if (value !== undefined) headers[name] = value;
  }
  // Text stays readable in the database. NUL is the one character Postgres
  // cannot store in JSONB, so it goes through base64 like binary data.
  const text = body.toString("utf8");
  const isText = !text.includes("\0") && Buffer.from(text, "utf8").equals(body);
  return isText
    ? { status, headers, body: text, encoding: "utf8" }
    : { status, headers, body: body.toString("base64"), encoding: "base64" };
}

/** Restore what {@link encodeResponse} captured (or a pre-0.1.6 JSON record). */
export function decodeResponse(stored: StoredResponse): {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
} {
  const replayed = { "idempotent-replayed": "true" };
  if (!stored.encoding) {
    return {
      status: stored.status,
      headers: { "content-type": "application/json; charset=utf-8", ...replayed },
      body: Buffer.from(JSON.stringify(stored.body ?? null)),
    };
  }
  return {
    status: stored.status,
    headers: { ...stored.headers, ...replayed },
    body: Buffer.from(stored.body as string, stored.encoding),
  };
}

/**
 * Verify a request signed in either supported format, preferring Standard
 * Webhooks because its signature also covers the message id. Throws on failure.
 */
export function verifyRequest(
  headers: HeadersLike,
  body: string,
  secret: string | string[],
  toleranceSec: number | undefined,
): { id: string | undefined } {
  if (readHeader(headers, SIGNATURE_HEADER) === undefined || isStandard(headers)) {
    try {
      return { id: verifyStandardWebhook({ secret, body, headers, toleranceSec }).id };
    } catch (error) {
      if (readHeader(headers, SIGNATURE_HEADER) === undefined) throw error;
    }
  }
  verify({ secret, body, header: readHeader(headers, SIGNATURE_HEADER) ?? "", toleranceSec });
  return { id: undefined };
}

function isStandard(headers: HeadersLike): boolean {
  return readHeader(headers, "webhook-signature") !== undefined;
}
