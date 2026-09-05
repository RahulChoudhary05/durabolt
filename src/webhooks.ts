import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { DeliveryError, SignatureVerificationError } from "./errors.js";
import type { NewOutboxMessage, OutboxMessage, Store } from "./types.js";

/** Default header carrying the durabolt signature. */
export const SIGNATURE_HEADER = "Durabolt-Signature";

/**
 * Library version, sent as the `user-agent` on outbound webhook deliveries so
 * receivers can identify the sender. Kept in sync with package.json at release.
 */
export const VERSION = "0.1.5";

/**
 * Generate a cryptographically secure random hex string suitable as a
 * WEBHOOK_SECRET. Uses 32 bytes (256 bits) of entropy from `crypto.randomBytes`.
 *
 * @example
 * ```ts
 * const secret = generateSecret();
 * // => "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"
 * ```
 */
export function generateSecret(): string {
  return randomBytes(32).toString("hex");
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
  /** The shared signing secret. */
  secret: string;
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

  const expected = sign(options.secret, `${parsed.timestamp}.${options.body}`);
  if (!constantTimeEqualHex(expected, parsed.signature)) {
    throw new SignatureVerificationError();
  }

  return { timestamp: parsed.timestamp };
}

/**
 * Constant-time comparison of two hex strings. Padding is applied so the
 * comparison always processes the full length of the longer input, preventing
 * timing side-channels even when inputs differ in length.
 */
function constantTimeEqualHex(a: string, b: string): boolean {
  const maxLen = Math.max(a.length, b.length);
  // Pad both to maxLen with zeros so timingSafeEqual always sees equal-size buffers.
  const bufA = Buffer.from(a.padEnd(maxLen, "0"), "hex");
  const bufB = Buffer.from(b.padEnd(maxLen, "0"), "hex");
  if (bufA.length === 0 && bufB.length === 0) return true;
  try {
    return timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

/** Input for {@link sendWebhook}. */
export interface SendWebhookInput {
  /** Destination URL. */
  url: string;
  /** Event/topic name (also sent as the `Durabolt-Topic` header). */
  event: string;
  /** JSON-serialisable event payload (becomes the POST body). */
  payload: unknown;
  /** Optional HMAC signing secret; when set, a signature header is attached. */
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
    ...message.headers,
  };
  if (message.secret) {
    headers[SIGNATURE_HEADER] = buildSignatureHeader(message.secret, body, timestampSec);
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
    );
  }
}
