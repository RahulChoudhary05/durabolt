import { afterEach, describe, expect, it } from "vitest";
import express, { type Express } from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { buildSignatureHeader, MemoryStore } from "../src/index.js";
import { idempotency, verifyWebhook } from "../src/adapters/express.js";

const servers: http.Server[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function serve(handler: http.RequestListener | Express): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const post = (url: string, key?: string, body?: unknown, init: RequestInit = {}) =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "idempotency-key": key } : {}),
      ...(init.headers as Record<string, string>),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: init.signal,
  });

describe("Express idempotency middleware", () => {
  it("passes through without a key, unless required", async () => {
    const store = new MemoryStore();
    let calls = 0;
    const app = express();
    app.post("/open", idempotency(store), (_req, res) => void res.json({ n: ++calls }));
    app.post("/strict", idempotency(store, { required: true }), (_req, res) => void res.json({}));
    const url = await serve(app);

    await post(`${url}/open`);
    await post(`${url}/open`);
    expect(calls).toBe(2);
    expect((await post(`${url}/strict`)).status).toBe(400);
    expect((await post(`${url}/open`, "x".repeat(256))).status).toBe(400);
  });

  it("replays status, headers and exact bytes for any content type", async () => {
    const store = new MemoryStore();
    const binary = Buffer.from([0, 255, 1, 254, 0, 128]);
    let calls = 0;
    const app = express();
    app.use(idempotency(store));
    app.post("/json", (_q, res) => (calls++, void res.status(201).location("/x/1").json({ b: 1, a: "é" })));
    app.post("/text", (_q, res) => (calls++, void res.type("text").send("hello")));
    app.post("/binary", (_q, res) => (calls++, void res.type("application/octet-stream").send(binary)));
    app.post("/empty", (_q, res) => (calls++, void res.sendStatus(204)));
    app.post("/stream", (_q, res) => {
      calls++;
      res.writeHead(200, { "Content-Type": "text/csv" });
      res.write("a,b\n");
      res.write(Buffer.from("1,2\n"));
      res.end();
    });
    const url = await serve(app);

    for (const path of ["json", "text", "binary", "empty", "stream"]) {
      const first = await post(`${url}/${path}`, "k");
      const replay = await post(`${url}/${path}`, "k");
      expect(replay.status, path).toBe(first.status);
      expect(replay.headers.get("content-type"), path).toBe(first.headers.get("content-type"));
      expect(replay.headers.get("location")).toBe(first.headers.get("location"));
      expect(first.headers.get("idempotent-replayed")).toBeNull();
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(Buffer.from(await replay.arrayBuffer())).toEqual(Buffer.from(await first.arrayBuffer()));
    }
    expect(calls).toBe(5);
  });

  it("replays records written by 0.1.5", async () => {
    const store = new MemoryStore();
    await store.idempotencyBegin("http:POST:/t:old", null);
    await store.idempotencyComplete("http:POST:/t:old", { status: 201, body: { id: "ch_1" } });
    const app = express();
    app.post("/t", idempotency(store), () => expect.unreachable());
    const res = await post(`${await serve(app)}/t`, "old", { any: "body" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "ch_1" });
  });

  it("does not repeat the side-effect when a client times out and retries", async () => {
    const store = new MemoryStore();
    let charges = 0;
    const app = express();
    app.post("/charge", idempotency(store), async (_req, res) => {
      charges++;
      await sleep(250);
      res.json({ charge: charges });
    });
    const url = `${await serve(app)}/charge`;

    await expect(post(url, "k", undefined, { signal: AbortSignal.timeout(80) })).rejects.toThrow();
    const retry = await post(url, "k");
    expect(await retry.json()).toEqual({ charge: 1 });
    expect(charges).toBe(1);
  });

  it("answers 409 while the first request is still running", async () => {
    const store = new MemoryStore();
    const app = express();
    app.post("/t", idempotency(store, { waitForPendingMs: 20 }), async (_q, res) => {
      await sleep(200);
      res.json({});
    });
    const url = `${await serve(app)}/t`;
    const first = post(url, "k");
    await sleep(60);
    expect((await post(url, "k")).status).toBe(409);
    expect((await first).status).toBe(200);
  });

  it("answers 422 when a key is reused with a different body", async () => {
    const store = new MemoryStore();
    const app = express();
    app.use(express.json());
    app.post("/t", idempotency(store), (req, res) => void res.json(req.body));
    app.post("/off", idempotency(store, { fingerprint: false }), (req, res) => void res.json(req.body));
    app.post(
      "/custom",
      idempotency(store, { fingerprint: (req) => req.body.amount }),
      (req, res) => void res.json(req.body),
    );
    const url = await serve(app);

    await post(`${url}/t`, "k", { amount: 1 });
    expect((await post(`${url}/t`, "k", { amount: 1 })).status).toBe(200);
    expect((await post(`${url}/t`, "k", { amount: 2 })).status).toBe(422);
    await post(`${url}/off`, "k", { amount: 1 });
    expect((await post(`${url}/off`, "k", { amount: 2 })).status).toBe(200);
    await post(`${url}/custom`, "k", { amount: 1, at: 1 });
    expect((await post(`${url}/custom`, "k", { amount: 1, at: 2 })).status).toBe(200);
    expect((await post(`${url}/custom`, "k", { amount: 2, at: 1 })).status).toBe(422);
  });

  it("isolates tenants through scope", async () => {
    const store = new MemoryStore();
    const app = express();
    app.post(
      "/t",
      idempotency(store, { scope: (req) => `${req.header("x-user")}:${req.originalUrl}` }),
      (req, res) => void res.json({ user: req.header("x-user") }),
    );
    const url = `${await serve(app)}/t`;
    await post(url, "1", undefined, { headers: { "x-user": "ann" } });
    const res = await post(url, "1", undefined, { headers: { "x-user": "bob" } });
    expect(await res.json()).toEqual({ user: "bob" });
  });

  it("releases the key on a 5xx or a thrown error", async () => {
    const store = new MemoryStore();
    let calls = 0;
    const app = express();
    app.post("/t", idempotency(store), (_req, res) => {
      if (++calls === 1) return void res.status(503).json({ error: "down" });
      if (calls === 2) throw new Error("boom");
      res.json({ ok: true });
    });
    app.use(((_e, _q, res, _n) => void res.status(500).end()) as express.ErrorRequestHandler);
    const url = `${await serve(app)}/t`;
    expect((await post(url, "k")).status).toBe(503);
    expect((await post(url, "k")).status).toBe(500);
    expect((await post(url, "k")).status).toBe(200);
  });

  it("has saved the response before the client sees it", async () => {
    const store = new MemoryStore();
    const complete = store.idempotencyComplete.bind(store);
    store.idempotencyComplete = async (...args) => (await sleep(50), complete(...args));
    const app = express();
    app.post("/t", idempotency(store), (_q, res) => void res.json({}));
    await post(`${await serve(app)}/t`, "k");
    expect((await store.idempotencyGet("http:POST:/t:k"))?.status).toBe("completed");
  });

  it("works on a bare node http server", async () => {
    const store = new MemoryStore();
    let calls = 0;
    const middleware = idempotency(store);
    const url = await serve((req: http.IncomingMessage, res: http.ServerResponse) =>
      middleware(req, res, () => {
        calls++;
        res.end("plain");
      }),
    );
    await post(url, "k");
    expect(await (await post(url, "k")).text()).toBe("plain");
    expect(calls).toBe(1);
  });
});

describe("Express verifyWebhook middleware", () => {
  const secret = "whsec_" + Buffer.from("a-32-byte-secret-for-the-tests!!").toString("base64");
  const app = () => {
    const a = express();
    a.use(express.json({ verify: (req, _res, buf) => void ((req as any).rawBody = buf.toString()) }));
    a.post("/hook", verifyWebhook({ secret }), (_req, res) => void res.json({ ok: true }));
    a.post("/rotating", verifyWebhook({ secret: () => ["new", secret] }), (_q, res) => void res.json({}));
    return a;
  };
  const signed = (value: string) => ({ headers: { "durabolt-signature": value } });

  it("accepts a valid signature and rejects missing or invalid ones", async () => {
    const url = `${await serve(app())}/hook`;
    const header = buildSignatureHeader(secret, JSON.stringify({ e: 1 }));

    expect((await post(url, undefined, { e: 1 }, signed(header))).status).toBe(200);
    const missing = await post(url, undefined, { e: 1 });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toHaveProperty("error", "bad_request");
    const tampered = await post(url, undefined, { e: 2 }, signed(header));
    expect(tampered.status).toBe(400);
    expect(await tampered.json()).toHaveProperty("error", "invalid_signature");
  });

  it("accepts any of several secrets during a rotation", async () => {
    const url = `${await serve(app())}/rotating`;
    const header = buildSignatureHeader(secret, "{}");
    expect((await post(url, undefined, {}, signed(header))).status).toBe(200);
  });
});
