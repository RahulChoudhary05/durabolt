import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { DeliveryError, SignatureVerificationError } from "./errors.js";
import type { NewOutboxMessage, OutboxMessage, Store } from "./types.js";

/** Default header carrying the durabolt signature. */
export const SIGNATURE_HEADER = "Durabolt-Signature";

/**
 * Library version, sent as the `user-agent` on outbound webhook deliveries so
 * receivers can identify the sender. Kept in sync with package.json at release.
 */
export const VERSION = "0.1.6";

/**
 * Generate a cryptographically secure random hex string suitable as a
 * WEBHOOK_SECRET. Uses 32 bytes (256 bits) of entropy from `crypto.randomBytes`.
 *
 * With `"standard"`, returns the `whsec_<base64>` form defined by
 * [Standard Webhooks](https://www.standardwebhooks.com), which receivers can use
 * with any off-the-shelf Standard Webhooks library.
 *
 * @example
 * ```ts
 * const secret = generateSecret();
 * // => "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"
 * ```
 */
export function generateSecret(format: "hex" | "standard" = "hex"): string {
  const bytes = randomBytes(32);
  return format === "standard" ? `whsec_${bytes.toString("base64")}` : bytes.toString("hex");
}

/** Compute the raw HMAC-SHA256 hex digest of `signedPayload`. */
export function sign(secret: string, signedPayload: string): string {
  return createHmac("sha256", secret).update(signedPayload).digest("hex");
}

/**
 * Build a signature header value of the form `t=<unixSeconds>,v1=<hexHmac>`,
 * where the HMAC is computed over `"<t>.<body>"`. Including the timestamp in the
 * signed payload prevents replay of an old body with a fresh timestamp.
 */
export function buildSignatureHeader(
  secret: string,
  body: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
): string {
  const v1 = sign(secret, `${timestampSec}.${body}`);
  return `t=${timestampSec},v1=${v1}`;
}

/** Parse a `t=...,v1=...` signature header into its parts. */
export function parseSignatureHeader(
  header: string,
): { timestamp: number; signature: string } | null {
  let timestamp: number | null = null;
  let signature: string | null = null;
  for (const part of header.split(",")) {
    const [key, value] = part.split("=", 2);
    if (!key || value === undefined) continue;
    const k = key.trim();
    if (k === "t") timestamp = Number.parseInt(value.trim(), 10);
    else if (k === "v1") signature = value.trim();
  }
  if (timestamp === null || Number.isNaN(timestamp) || !signature) return null;
  return { timestamp, signature };
}

/** Options for {@link verify}. */
export interface VerifyOptions {
  /** The shared signing secret, or several to accept during a key rotation. */
  secret: string | string[];
  /** The raw request body as received (must be the exact bytes/string). */
  body: string;
  /** The signature header value received from the sender. */
  header: string;
  /** Max age of the signed timestamp, in seconds. Default 300. */
  toleranceSec?: number;
  /** Injectable clock (unix seconds) for tests. */
  nowSec?: number;
}

/**
 * Verify an inbound webhook signature. Throws {@link SignatureVerificationError}
 * on any mismatch, unknown format, or stale timestamp. Uses a constant-time
 * comparison to avoid timing attacks.
 *
 * @returns the verified timestamp (unix seconds) on success.
 */
export function verify(options: VerifyOptions): { timestamp: number } {
  const toleranceSec = options.toleranceSec ?? 300;
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);

  const parsed = parseSignatureHeader(options.header);
  if (!parsed) {
    throw new SignatureVerificationError("Malformed or missing signature header.");
  }

  if (Math.abs(nowSec - parsed.timestamp) > toleranceSec) {
    throw new SignatureVerificationError("Signature timestamp is outside the tolerance window.");
  }

  const signed = `${parsed.timestamp}.${options.body}`;
  if (!secretList(options.secret).some((s) => safeEqual(sign(s, signed), parsed.signature))) {
    throw new SignatureVerificationError();
  }

  return { timestamp: parsed.timestamp };
}

/** Normalise to a list, refusing empty secrets: anyone can sign with those. */
function secretList(secret: string | string[]): string[] {
  const secrets = Array.isArray(secret) ? secret : [secret];
  if (secrets.length === 0 || secrets.some((s) => !s)) {
    throw new SignatureVerificationError("Webhook secret is empty or undefined.");
  }
  return secrets;
}

/** Constant-time string comparison (only the length can be learned from timing). */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Decode a Standard Webhooks secret: base64, optionally prefixed with `whsec_`.
 * Returns null when it is not valid base64 and so cannot be used in that scheme.
 */
function standardKey(secret: string): Buffer | null {
  const encoded = secret.trim().replace(/^whsec_/, "");
  if (!/^(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    return null;
  }
  return Buffer.from(encoded, "base64");
}

function standardSignature(key: Buffer, id: string, timestamp: string, body: string): string {
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

/** Request headers in any common shape: Node's `req.headers`, a `Headers`, or a plain object. */
export type HeadersLike =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

/** Read one header from a {@link HeadersLike}, case-insensitively. */
export function readHeader(headers: HeadersLike, name: string): string | undefined {
  if (typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get(name: string): string | null }).get(name) ?? undefined;
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) {
      return (Array.isArray(value) ? value[0] : value) as string | undefined;
    }
  }
  return undefined;
}

/** Options for {@link verifyStandardWebhook}. */
export interface VerifyStandardOptions {
  /** The `whsec_...` secret, or several to accept during a key rotation. */
  secret: string | string[];
  /** The raw request body as received (must be the exact string). */
  body: string;
  /** The request headers: Node's `req.headers`, a fetch `Headers`, or a plain object. */
  headers: HeadersLike;
  /** Max age of the signed timestamp, in seconds. Default 300. */
  toleranceSec?: number;
  /** Injectable clock (unix seconds) for tests. */
  nowSec?: number;
}

/**
 * Verify an inbound webhook from any sender that follows the
 * [Standard Webhooks](https://www.standardwebhooks.com) spec (symmetric `v1`
 * signatures). Throws {@link SignatureVerificationError} on any mismatch.
 *
 * @returns the message id and timestamp. The id is stable across the sender's
 * retries, so it is the natural key for `once()`:
 *
 * ```ts
 * const { id } = verifyStandardWebhook({ secret, body, headers: req.headers });
 * await once(store, `webhook:${id}`, () => handleEvent(JSON.parse(body)));
 * ```
 */
export function verifyStandardWebhook(options: VerifyStandardOptions): {
  id: string;
  timestamp: number;
} {
  const id = readHeader(options.headers, "webhook-id");
  const timestampHeader = readHeader(options.headers, "webhook-timestamp");
  const signatures = readHeader(options.headers, "webhook-signature");
  if (!id || !timestampHeader || !signatures || !/^\d+$/.test(timestampHeader)) {
    throw new SignatureVerificationError("Malformed or missing Standard Webhooks headers.");
  }

  const timestamp = Number(timestampHeader);
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestamp) > (options.toleranceSec ?? 300)) {
    throw new SignatureVerificationError("Signature timestamp is outside the tolerance window.");
  }

  const candidates = signatures.split(" ");
  for (const secret of secretList(options.secret)) {
    const key = standardKey(secret);
    if (!key) {
      throw new SignatureVerificationError("Standard Webhooks secret is not valid base64.");
    }
    const expected = standardSignature(key, id, timestampHeader, options.body);
    if (candidates.some((candidate) => safeEqual(candidate, expected))) return { id, timestamp };
  }
  throw new SignatureVerificationError();
}

/** Input for {@link sendWebhook}. */
export interface SendWebhookInput {
  /** Destination URL. */
  url: string;
  /** Event/topic name (also sent as the `Durabolt-Topic` header). */
  event: string;
  /** JSON-serialisable event payload (becomes the POST body). */
  payload: unknown;
  /**
   * Optional HMAC signing secret; when set, a `Durabolt-Signature` header is
   * attached. If it is also a valid Standard Webhooks secret (base64, usually
   * `whsec_...`; see {@link generateSecret}), the standard `webhook-id`,
   * `webhook-timestamp` and `webhook-signature` headers are sent as well.
   */
  secret?: string;
  /** Extra static headers to include on every attempt. */
  headers?: Record<string, string>;
  /** Max delivery attempts before dead-lettering. Default (store) applies. */
  maxAttempts?: number;
  /** Delay the first attempt until this epoch-ms. */
  availableAt?: number;
  /** Stable id for de-duplication. */
  id?: string;
}

/**
 * Durably enqueue a webhook for delivery. Returns once persisted; the {@link
 * Outbox} worker performs the signed, retried HTTP delivery in the background.
 */
export function sendWebhook(store: Store, input: SendWebhookInput): Promise<OutboxMessage> {
  const message: NewOutboxMessage = {
    topic: input.event,
    payload: input.payload,
    url: input.url,
    secret: input.secret,
    headers: input.headers,
    maxAttempts: input.maxAttempts,
    availableAt: input.availableAt,
    id: input.id,
  };
  return store.outboxEnqueue(message);
}

/** Options for a single webhook HTTP delivery attempt. */
export interface DeliverOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Perform one HTTP delivery attempt for a webhook outbox message. Resolves on a
 * 2xx response; throws {@link DeliveryError} on non-2xx, network error, or timeout.
 * Intended to be driven by the {@link Outbox} worker (with retries), not called
 * directly.
 */
export async function deliverWebhook(
  message: OutboxMessage,
  options: DeliverOptions = {},
): Promise<void> {
  const doFetch = options.fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch;
  if (!doFetch) {
    throw new DeliveryError(
      "global fetch is unavailable — use Node >= 18 or pass a fetchImpl.",
    );
  }
  if (!message.url) {
    throw new DeliveryError("Webhook message has no url.");
  }

  const body = JSON.stringify(message.payload ?? null);
  const timestampSec = Math.floor(Date.now() / 1000);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": `durabolt/${VERSION}`,
    "durabolt-id": message.id,
    "durabolt-topic": message.topic,
    "durabolt-timestamp": String(timestampSec),
  };
  // Lower-case custom names so they replace a default instead of doubling it.
  for (const [name, value] of Object.entries(message.headers)) headers[name.toLowerCase()] = value;
  if (message.secret) {
    delete headers[SIGNATURE_HEADER.toLowerCase()];
    headers[SIGNATURE_HEADER] = buildSignatureHeader(message.secret, body, timestampSec);
    const key = standardKey(message.secret);
    if (key) {
      const timestamp = String(timestampSec);
      headers["webhook-id"] = message.id;
      headers["webhook-timestamp"] = timestamp;
      headers["webhook-signature"] = standardSignature(key, message.id, timestamp, body);
    }
  }

  const timeoutMs = options.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await doFetch(message.url, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
      // Following a redirect would turn the POST into a GET and report whatever
      // page it lands on as a successful delivery. Treat 3xx as a failure.
      redirect: "manual",
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new DeliveryError(`POST ${message.url} failed: ${reason}`);
  } finally {
    clearTimeout(timer);
  }

  // Drain/close the body so the underlying connection is released back to the
  // pool promptly instead of lingering until GC (matters under high volume).
  try {
    await response.body?.cancel();
  } catch {
    /* body already consumed or unsupported — nothing to release */
  }

  if (!response.ok) {
    throw new DeliveryError(
      `POST ${message.url} returned HTTP ${response.status}`,
      response.status,
      parseRetryAfter(response.headers?.get("retry-after")),
    );
  }
}

/** Parse `Retry-After` (delta-seconds or an HTTP date) into ms from now. */
function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return ms > 0 ? ms : undefined;
}
