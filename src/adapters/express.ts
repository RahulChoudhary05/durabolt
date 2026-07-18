import type { NextFunction, Request, RequestHandler, Response } from "express";
import { sleep } from "../retry.js";
import type { Store } from "../types.js";
import { verify, SIGNATURE_HEADER } from "../webhooks.js";
import { now } from "../util.js";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** Cached HTTP response shape stored per idempotency key. */
interface CachedResponse {
  status: number;
  body: unknown;
}

/** Options for {@link idempotency}. */
export interface IdempotencyMiddlewareOptions {
  /** Request header carrying the idempotency key. Default `Idempotency-Key`. */
  header?: string;
  /** How long a cached response stays valid, in ms. Default 24h. */
  ttlMs?: number | null;
  /** Namespacing function so the same key on different routes does not collide. */
  scope?: (req: Request) => string;
  /** Prefix for stored keys. Default `http:`. */
  keyPrefix?: string;
  /** How long to wait for a concurrent duplicate to finish, in ms. Default 10_000. */
  waitForPendingMs?: number;
  /** Poll interval while waiting, in ms. Default 50. */
  pollIntervalMs?: number;
  /**
   * If set, a `pending` reservation left behind by a crashed request becomes
   * reclaimable after this many ms (crash recovery). Unlike the `once()` helper,
   * the HTTP path does not heartbeat, so set this safely above your longest
   * expected request time. Left unset by default: a pending key stays reserved
   * until its `ttlMs` expires.
   */
  staleAfterMs?: number;
}

/**
 * Make an Express route idempotent using an `Idempotency-Key` header.
 *
 * The first request runs your handler and the JSON response is cached. Repeat
 * requests with the same key replay the exact cached response without running
 * the handler again — safe client retries with no duplicate side-effects.
 * Failed responses (HTTP >= 500) release the key so the request can be retried.
 */
export function idempotency(
  store: Store,
  options: IdempotencyMiddlewareOptions = {},
): RequestHandler {
  const header = (options.header ?? "Idempotency-Key").toLowerCase();
  const ttlMs = options.ttlMs === undefined ? DEFAULT_TTL_MS : options.ttlMs;
  const keyPrefix = options.keyPrefix ?? "http:";
  const scope = options.scope ?? ((req: Request) => `${req.method}:${req.originalUrl}`);
  const waitForPendingMs = options.waitForPendingMs ?? 10_000;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const staleAfterMs = options.staleAfterMs;

  return function idempotencyHandler(req: Request, res: Response, next: NextFunction): void {
    const rawKey = req.headers[header];
    const key = Array.isArray(rawKey) ? rawKey[0] : rawKey;
    if (!key) {
      next();
      return;
    }
    const storeKey = `${keyPrefix}${scope(req)}:${key}`;

    void (async () => {
      let begin;
      try {
        begin = await store.idempotencyBegin(storeKey, ttlMs, staleAfterMs);
      } catch (error) {
        next(error);
        return;
      }

      if (begin.status === "completed") {
        replay(res, begin.response as CachedResponse);
        return;
      }

      if (begin.status === "pending") {
        const cached = await waitForCompleted(store, storeKey, waitForPendingMs, pollIntervalMs);
        if (cached) {
          replay(res, cached);
        } else {
          res.status(409).json({
            error: "conflict",
            message: "A request with this Idempotency-Key is still being processed.",
          });
        }
        return;
      }

      // status === "new": we own the key. Capture the response as it is sent.
      captureResponse(store, storeKey, res);
      next();
    })();
  };
}

function replay(res: Response, cached: CachedResponse): void {
  res.setHeader("Idempotent-Replayed", "true");
  res.status(cached.status).json(cached.body);
}

function captureResponse(store: Store, storeKey: string, res: Response): void {
  const originalJson = res.json.bind(res);
  let handled = false;

  res.json = ((body: unknown) => {
    handled = true;
    const status = res.statusCode;
    if (status >= 500) {
      void store.idempotencyFail(storeKey).catch(() => undefined);
    } else {
      void store.idempotencyComplete(storeKey, { status, body }).catch(() => undefined);
    }
    return originalJson(body);
  }) as typeof res.json;

  res.on("finish", () => {
    if (handled) return;
    // A non-JSON response (or none) was sent.
    if (res.statusCode >= 500) {
      void store.idempotencyFail(storeKey).catch(() => undefined);
    } else {
      void store
        .idempotencyComplete(storeKey, { status: res.statusCode, body: null })
        .catch(() => undefined);
    }
  });

  res.on("close", () => {
    if (!handled && !res.writableEnded) {
      // Client aborted before completion — release the key for a retry.
      void store.idempotencyFail(storeKey).catch(() => undefined);
    }
  });
}

async function waitForCompleted(
  store: Store,
  storeKey: string,
  waitMs: number,
  pollMs: number,
): Promise<CachedResponse | null> {
  const deadline = now() + waitMs;
  for (;;) {
    const record = await store.idempotencyGet(storeKey);
    if (record?.status === "completed") return record.response as CachedResponse;
    if (!record || now() >= deadline) return null;
    await sleep(pollMs);
  }
}

/** Options for {@link verifyWebhook}. */
export interface VerifyWebhookMiddlewareOptions {
  /** Shared secret, or a function that resolves one from the request. */
  secret: string | ((req: Request) => string | undefined);
  /** Header carrying the signature. Default `Durabolt-Signature`. */
  header?: string;
  /** Max age of the signed timestamp, in seconds. Default 300. */
  toleranceSec?: number;
}

/**
 * Verify inbound webhook signatures on an Express route.
 *
 * Requires the raw request body. Capture it with the JSON body parser's
 * `verify` hook:
 *
 * ```ts
 * app.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf.toString("utf8"); } }));
 * app.post("/webhooks", verifyWebhook({ secret: process.env.WEBHOOK_SECRET! }), handler);
 * ```
 */
export function verifyWebhook(options: VerifyWebhookMiddlewareOptions): RequestHandler {
  const header = (options.header ?? SIGNATURE_HEADER).toLowerCase();
  return function verifyWebhookHandler(req: Request, res: Response, next: NextFunction): void {
    const rawSig = req.headers[header];
    const signature = Array.isArray(rawSig) ? rawSig[0] : rawSig;
    const rawBody = getRawBody(req);
    const secret = typeof options.secret === "function" ? options.secret(req) : options.secret;

    if (!signature || rawBody === undefined || !secret) {
      res.status(400).json({ error: "bad_request", message: "Missing signature, raw body, or secret." });
      return;
    }

    try {
      verify({ secret, body: rawBody, header: signature, toleranceSec: options.toleranceSec });
      next();
    } catch {
      res.status(400).json({ error: "invalid_signature", message: "Webhook signature verification failed." });
    }
  };
}

function getRawBody(req: Request): string | undefined {
  const raw = (req as Request & { rawBody?: unknown }).rawBody;
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (typeof req.body === "string") return req.body;
  return undefined;
}
