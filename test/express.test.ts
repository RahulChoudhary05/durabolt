import { describe, it, expect } from "vitest";
import { MemoryStore } from "../src/index.js";
import { idempotency, verifyWebhook } from "../src/adapters/express.js";
import { buildSignatureHeader } from "../src/webhooks.js";

let req: any, res: any, next: any;

function mockRequest(overrides: Record<string, unknown> = {}) {
  req = {
    method: "POST",
    originalUrl: "/charge",
    headers: {},
    body: {},
    rawBody: "",
    ...overrides,
  };
  return req;
}

function mockResponse() {
  let _code = 200;
  const called: { jsonArgs: unknown[][]; statusArgs: unknown[][]; setHeaderArgs: string[][] } = {
    jsonArgs: [],
    statusArgs: [],
    setHeaderArgs: [],
  };
  res = {
    json: (body: unknown) => { called.jsonArgs.push([body]); return res; },
    status: (c: number) => { called.statusArgs.push([c]); _code = c; return res; },
    setHeader: (k: string, v: string) => { called.setHeaderArgs.push([k, v]); return res; },
    on: () => res,
    get statusCode() { return _code; },
    set statusCode(c: number) { _code = c; },
    writableEnded: false,
    _called: called,
  };
  return res;
}

describe("Express idempotency middleware", () => {
  it("passes through when no Idempotency-Key header", () => {
    const store = new MemoryStore();
    const middleware = idempotency(store);
    mockRequest();
    mockResponse();
    let nextCalled = false;
    next = () => { nextCalled = true; };

    middleware(req, res, next);
    expect(nextCalled).toBe(true);
  });

  it("caches and replays a JSON response", async () => {
    const store = new MemoryStore();
    const middleware = idempotency(store);

    // First request — should execute and cache
    mockRequest({ headers: { "idempotency-key": "key-1" } });
    const res1 = mockResponse();
    let next1Called = false;
    const next1 = () => {
      next1Called = true;
      res1.statusCode = 201;
      res1.json({ id: "ch_1" });
    };

    middleware(req, res1, next1);
    await new Promise((r) => setTimeout(r, 50));

    expect(next1Called).toBe(true);
    expect(res1._called.jsonArgs[0][0]).toEqual({ id: "ch_1" });

    // Second request with same key — should replay
    mockRequest({ headers: { "idempotency-key": "key-1" } });
    const res2 = mockResponse();
    let next2Called = false;
    const next2 = () => {
      next2Called = true;
      res2.statusCode = 200;
      res2.json({ id: "ch_2" });
    };

    middleware(req, res2, next2);
    await new Promise((r) => setTimeout(r, 50));

    expect(next2Called).toBe(false);
    expect(res2._called.jsonArgs[0][0]).toEqual({ id: "ch_1" });
    expect(res2._called.statusArgs[0][0]).toBe(201);
  });

  it("releases key on 5xx response", async () => {
    const store = new MemoryStore();
    const middleware = idempotency(store);
    mockRequest({ headers: { "idempotency-key": "key-5xx" } });
    const r = mockResponse();
    next = () => {
      r.statusCode = 500;
      r.json({ error: "internal" });
    };

    middleware(req, r, next);
    await new Promise((r2) => setTimeout(r2, 50));

    const begin = await store.idempotencyBegin("http:POST:/charge:key-5xx", 60000);
    expect(begin.status).toBe("new");
  });
});

describe("Express verifyWebhook middleware", () => {
  it("rejects missing signature", () => {
    const middleware = verifyWebhook({ secret: "s" });
    mockRequest();
    const r = mockResponse();
    let nc = false;
    const n = () => { nc = true; };

    middleware(req, r, n);
    expect(nc).toBe(false);
    expect(r._called.jsonArgs[0][0]).toHaveProperty("error", "bad_request");
  });

  it("passes valid signature through", () => {
    const secret = "whsec_test";
    const body = JSON.stringify({ event: "test" });
    const header = buildSignatureHeader(secret, body, Math.floor(Date.now() / 1000));

    const middleware = verifyWebhook({ secret });
    mockRequest({ headers: { "durabolt-signature": header }, rawBody: body });
    const r = mockResponse();
    let nc = false;
    const n = () => { nc = true; };

    middleware(req, r, n);
    expect(nc).toBe(true);
    expect(r._called.jsonArgs.length).toBe(0);
  });

  it("rejects invalid signature", () => {
    const middleware = verifyWebhook({ secret: "real-secret" });
    mockRequest({ headers: { "durabolt-signature": "t=1000,v1=bad" }, rawBody: '{"event":"test"}' });
    const r = mockResponse();
    let nc = false;
    const n = () => { nc = true; };

    middleware(req, r, n);
    expect(nc).toBe(false);
    expect(r._called.jsonArgs[0][0]).toHaveProperty("error", "invalid_signature");
  });
});
