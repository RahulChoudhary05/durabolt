import {
  checkKey,
  decodeResponse,
  encodeResponse,
  hashPayload,
  reserve,
  verifyRequest,
  type HttpIdempotencyOptions,
} from "../http.js";
import type { Store } from "../types.js";

/** Options for {@link withIdempotency}. */
export interface WebIdempotencyOptions<Req extends Request = Request>
  extends HttpIdempotencyOptions {
  /**
   * Namespace for keys. Defaults to method + path + query. **On a multi-user API
   * include the authenticated user or tenant**, so one client can never be served
   * another client's stored response by sending the same key.
   */
  scope?: (request: Req) => string | Promise<string>;
  /**
   * Detects a key being reused for a *different* request, which is answered with
   * HTTP 422. By default the request body is hashed; pass a function to choose
   * what identifies a request (read from the clone it is given), or `false` to
   * disable the check.
   */
  fingerprint?: false | ((request: Request) => unknown);
}

/**
 * Make any `Request -> Response` handler idempotent using an `Idempotency-Key`
 * header. Works wherever handlers use the web-standard types: Next.js route
 * handlers, Hono, Bun, Deno, SvelteKit, Remix, Astro, …
 *
 * The response is saved before it is returned, and replayed byte-for-byte to
 * repeat requests. Responses with status >= 500, and handlers that throw,
 * release the key so the request can be retried. The response body is buffered,
 * so do not wrap endpoints that stream indefinitely.
 *
 * @example Next.js — app/api/charge/route.ts
 * ```ts
 * export const POST = withIdempotency(store, async (request) => {
 *   const { amount } = await request.json();
 *   return Response.json(await chargeCard(amount), { status: 201 });
 * });
 * ```
 */
export function withIdempotency<Req extends Request, Args extends unknown[]>(
  store: Store,
  handler: (request: Req, ...args: Args) => Response | Promise<Response>,
  options: WebIdempotencyOptions<Req> = {},
): (request: Req, ...args: Args) => Promise<Response> {
  return async (request, ...args) => {
    const key = request.headers.get(options.header ?? "Idempotency-Key") ?? undefined;
    const rejection = checkKey(key, options);
    if (rejection) {
      return json(rejection.status, { error: rejection.error, message: rejection.message });
    }
    if (!key) return handler(request, ...args);

    const url = new URL(request.url);
    const scope =
      (await options.scope?.(request)) ?? `${request.method}:${url.pathname}${url.search}`;
    const reservation = await reserve(store, scope, key, await fingerprintOf(request, options), options);

    if (reservation.kind === "reject") {
      const { status, error, message } = reservation.rejection;
      return json(status, { error, message });
    }
    if (reservation.kind === "replay") {
      const { status, headers, body } = decodeResponse(reservation.response);
      return new Response(hasBody(status) ? new Uint8Array(body) : null, { status, headers });
    }

    let response: Response;
    let body: Buffer;
    try {
      response = await handler(request, ...args);
      body = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      await reservation.release();
      throw error;
    }
    await reservation.settle(
      encodeResponse(response.status, body, (name) => response.headers.get(name) ?? undefined),
    );
    return new Response(hasBody(response.status) ? new Uint8Array(body) : null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

/** Options for {@link verifyWebhookRequest}. */
export interface VerifyWebhookRequestOptions {
  /** Shared secret, or several to accept during a key rotation. */
  secret: string | string[];
  /** Max age of the signed timestamp, in seconds. Default 300. */
  toleranceSec?: number;
}

/**
 * Verify an inbound webhook `Request`, sent by durabolt or by any sender
 * following the Standard Webhooks spec. Consumes the request body.
 *
 * Throws `SignatureVerificationError` when the signature is not valid.
 *
 * @returns the raw `body` text, and the message `id` when it was covered by the
 * signature (Standard Webhooks format), for de-duplicating with `once()`.
 */
export async function verifyWebhookRequest(
  request: Request,
  options: VerifyWebhookRequestOptions,
): Promise<{ body: string; id: string | undefined }> {
  const body = await request.text();
  const { id } = verifyRequest(request.headers, body, options.secret, options.toleranceSec);
  return { body, id };
}

async function fingerprintOf<Req extends Request>(
  request: Req,
  options: WebIdempotencyOptions<Req>,
): Promise<string | undefined> {
  if (options.fingerprint === false) return undefined;
  const copy = request.clone();
  return hashPayload(
    options.fingerprint
      ? await options.fingerprint(copy)
      : new Uint8Array(await copy.arrayBuffer()),
  );
}

/** Statuses for which the Response constructor forbids a body. */
function hasBody(status: number): boolean {
  return status !== 204 && status !== 205 && status !== 304;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
