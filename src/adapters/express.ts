import type { IncomingMessage, ServerResponse } from "node:http";
import {
  checkKey,
  decodeResponse,
  encodeResponse,
  hashPayload,
  reserve,
  verifyRequest,
  type HttpIdempotencyOptions,
  type Rejection,
  type Reservation,
} from "../http.js";
import type { Store } from "../types.js";
import { verify, SIGNATURE_HEADER } from "../webhooks.js";

/**
 * How long a handler may keep its key after the client has gone away without the
 * handler ever responding. Until then it is assumed to still be working.
 */
const DISCONNECT_GRACE_MS = 5 * 60_000;

/**
 * The parts of an Express request these helpers rely on. Structural, so durabolt
 * needs neither `express` nor its types, and works with any Connect-style server.
 */
export interface HttpRequest extends IncomingMessage {
  originalUrl: string;
  /* eslint-disable @typescript-eslint/no-explicit-any */
  body: any;
  params: any;
  query: any;
  user?: any;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  get(name: string): string | undefined;
  header(name: string): string | undefined;
}

/** A Connect/Express middleware function. */
export type Middleware = (
  req: IncomingMessage,
  res: ServerResponse,
  next: (error?: unknown) => void,
) => void;

/** Options for {@link idempotency}. */
export interface IdempotencyMiddlewareOptions<Req extends IncomingMessage = HttpRequest>
  extends HttpIdempotencyOptions {
  /**
   * Namespace for keys. Defaults to method + URL. **On a multi-user API include
   * the authenticated user or tenant**, so one client can never be served
   * another client's stored response by sending the same key:
   *
   * ```ts
   * idempotency(store, { scope: (req) => `${req.user.id}:${req.method}:${req.originalUrl}` })
   * ```
   */
  scope?: (req: Req) => string;
  /**
   * Detects a key being reused for a *different* request, which is answered with
   * HTTP 422 rather than an unrelated stored response. By default the parsed (or
   * raw) body is hashed; pass a function to choose what identifies a request, or
   * `false` to disable the check. Needs a body parser to run first.
   */
  fingerprint?: false | ((req: Req) => unknown);
}

/**
 * Make an Express route idempotent using an `Idempotency-Key` header.
 *
 * The first request runs your handler, and its response is saved *before* it is
 * sent. Repeat requests with the same key get the exact same status, body and
 * content headers back without running the handler again. Responses of any type
 * are supported; a streamed response is recorded in memory as it is sent.
 *
 * If the client disconnects, the key stays reserved while the handler finishes,
 * so a client that timed out and retries does not repeat the side-effect. Failed
 * responses (HTTP >= 500) release the key so the request can be retried.
 */
export function idempotency<Req extends IncomingMessage = HttpRequest>(
  store: Store,
  options: IdempotencyMiddlewareOptions<Req> = {},
): Middleware {
  const header = (options.header ?? "Idempotency-Key").toLowerCase();

  return function idempotencyHandler(request, res, next): void {
    const req = request as Req & HttpRequest;
    const rawKey = req.headers[header];
    const key = Array.isArray(rawKey) ? rawKey[0] : rawKey;

    const rejection = checkKey(key, options);
    if (rejection) return reject(res, rejection);
    if (!key) return next();

    void (async () => {
      let reservation: Reservation;
      try {
        const scope = options.scope?.(req) ?? `${req.method}:${req.originalUrl ?? req.url}`;
        reservation = await reserve(store, scope, key, fingerprintOf(req, options), options);
      } catch (error) {
        return next(error);
      }

      if (reservation.kind === "reject") return reject(res, reservation.rejection);
      if (reservation.kind === "replay") {
        const { status, headers, body } = decodeResponse(reservation.response);
        res.statusCode = status;
        for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
        res.end(body);
        return;
      }
      captureResponse(res, reservation);
      next();
    })();
  };
}

function fingerprintOf<Req extends IncomingMessage>(
  req: Req & HttpRequest,
  options: IdempotencyMiddlewareOptions<Req>,
): string | undefined {
  if (options.fingerprint === false) return undefined;
  return hashPayload(options.fingerprint ? options.fingerprint(req) : (getRawBody(req) ?? req.body));
}

function reject(res: ServerResponse, { status, error, message }: Rejection): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ error, message }));
}

/**
 * Record everything the handler writes, and hold back the end of the response
 * until it has been saved: once the client has seen it, a retry must replay it.
 */
function captureResponse(
  res: ServerResponse,
  reservation: Extract<Reservation, { kind: "run" }>,
): void {
  const chunks: Buffer[] = [];
  const explicitHeaders: Record<string, unknown> = {};
  const writeHead = res.writeHead as (...args: unknown[]) => ServerResponse;
  const write = res.write as (...args: unknown[]) => boolean;
  const end = res.end as (...args: unknown[]) => ServerResponse;
  let ended = false;

  const collect = (chunk: unknown, encoding: unknown) => {
    if (typeof chunk === "string") {
      chunks.push(Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8"));
    } else if (chunk instanceof Uint8Array) {
      chunks.push(Buffer.from(chunk)); // copy: the caller may reuse its buffer
    }
  };

  // Headers passed straight to writeHead() are not visible through getHeader().
  res.writeHead = ((...args: unknown[]) => {
    const headers = args[args.length - 1];
    if (headers && typeof headers === "object" && !Array.isArray(headers)) {
      for (const [name, value] of Object.entries(headers)) explicitHeaders[name.toLowerCase()] = value;
    }
    return writeHead.apply(res, args);
  }) as typeof res.writeHead;

  res.write = ((...args: unknown[]) => {
    if (!ended) collect(args[0], args[1]);
    return write.apply(res, args);
  }) as typeof res.write;

  res.end = ((...args: unknown[]) => {
    if (ended) return res;
    ended = true;
    collect(args[0], args[1]);
    const response = encodeResponse(res.statusCode, Buffer.concat(chunks), (name) => {
      const value = explicitHeaders[name] ?? res.getHeader(name);
      return value === undefined ? undefined : String(value);
    });
    void reservation.settle(response).finally(() => {
      // Restore first: node's own end() may call write() internally.
      res.write = write as typeof res.write;
      res.writeHead = writeHead as typeof res.writeHead;
      end.apply(res, args);
    });
    return res;
  }) as typeof res.end;

  res.on("close", () => {
    if (ended) return;
    // The client went away, but the handler is probably still running. Releasing
    // the key here would let the client's retry repeat the side-effect.
    setTimeout(() => {
      if (!ended) reservation.abandon();
    }, DISCONNECT_GRACE_MS).unref();
  });
}

/** Options for {@link verifyWebhook}. */
export interface VerifyWebhookMiddlewareOptions<Req extends IncomingMessage = HttpRequest> {
  /** Shared secret(s), or a function that resolves them from the request. */
  secret: string | string[] | ((req: Req) => string | string[] | undefined);
  /**
   * Header carrying a durabolt-format signature. By default both
   * `Durabolt-Signature` and Standard Webhooks headers are accepted.
   */
  header?: string;
  /** Max age of the signed timestamp, in seconds. Default 300. */
  toleranceSec?: number;
}

/**
 * Verify inbound webhook signatures on an Express route: those sent by durabolt,
 * and those of any sender following the Standard Webhooks spec.
 *
 * Requires the raw request body. Capture it with the JSON body parser's
 * `verify` hook:
 *
 * ```ts
 * app.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf.toString("utf8"); } }));
 * app.post("/webhooks", verifyWebhook({ secret: process.env.WEBHOOK_SECRET! }), handler);
 * ```
 */
export function verifyWebhook<Req extends IncomingMessage = HttpRequest>(
  options: VerifyWebhookMiddlewareOptions<Req>,
): Middleware {
  const header = (options.header ?? SIGNATURE_HEADER).toLowerCase();
  return function verifyWebhookHandler(request, res, next): void {
    const req = request as Req & HttpRequest;
    const rawSig = req.headers[header];
    const signature = Array.isArray(rawSig) ? rawSig[0] : rawSig;
    const signed = signature || (!options.header && req.headers["webhook-signature"]);
    const body = getRawBody(req)?.toString("utf8");
    const secret = typeof options.secret === "function" ? options.secret(req) : options.secret;

    if (!signed || body === undefined || !secret) {
      return reject(res, {
        status: 400,
        error: "bad_request",
        message: "Missing signature, raw body, or secret.",
      });
    }

    try {
      if (options.header) {
        verify({ secret, body, header: signature ?? "", toleranceSec: options.toleranceSec });
      } else {
        verifyRequest(req.headers, body, secret, options.toleranceSec);
      }
    } catch {
      return reject(res, {
        status: 400,
        error: "invalid_signature",
        message: "Webhook signature verification failed.",
      });
    }
    next();
  };
}

function getRawBody(req: HttpRequest): Buffer | undefined {
  const raw = (req as { rawBody?: unknown }).rawBody ?? req.body;
  if (typeof raw === "string") return Buffer.from(raw);
  return Buffer.isBuffer(raw) ? raw : undefined;
}
