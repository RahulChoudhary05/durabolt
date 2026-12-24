/** Regression tests for failure modes fixed in 0.1.6. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  DeliveryError,
  generateSecret,
  MemoryStore,
  once,
  Outbox,
  PermanentError,
  ResultPersistenceError,
  runWorkflow,
  sendWebhook,
  SignatureVerificationError,
  verify,
  buildSignatureHeader,
  verifyStandardWebhook,
} from "../src/index.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("once()", () => {
  it("rides out a store outage while saving, without repeating the operation", async () => {
    const store = new MemoryStore();
    const complete = store.idempotencyComplete.bind(store);
    let outages = 2;
    store.idempotencyComplete = async (...args) => {
      if (outages-- > 0) throw new Error("db down");
      return complete(...args);
    };
    let charges = 0;
    const run = () => once(store, "k", async () => ++charges);
    expect(await run()).toBe(1);
    expect(await run()).toBe(1);
  });

  it("does not release the key when the result cannot be saved at all", async () => {
    const store = new MemoryStore();
    let charges = 0;
    const run = () =>
      once(store, "k", async () => ({ n: BigInt(++charges) }), { waitForPendingMs: 0 });
    const error = await run().catch((e) => e);
    expect(error).toBeInstanceOf(ResultPersistenceError);
    expect(error.result).toEqual({ n: 1n });
    await expect(run()).rejects.toThrow();
    expect(charges).toBe(1);
  });

  it("surfaces the original error even if releasing the key fails", async () => {
    const store = new MemoryStore();
    store.idempotencyFail = async () => Promise.reject(new Error("db down"));
    await expect(once(store, "k", () => Promise.reject(new Error("declined")))).rejects.toThrow("declined");
  });

  it("does not poll the store for duplicates within one process", async () => {
    const store = new MemoryStore();
    const get = vi.spyOn(store, "idempotencyGet");
    const run = () => once(store, "k", () => sleep(300).then(() => "r"));
    expect(await Promise.all([run(), run(), run()])).toEqual(["r", "r", "r"]);
    expect(get).toHaveBeenCalledTimes(2); // one read per duplicate
  });

  it("keeps a result for its full ttl after completion", async () => {
    let t = 0;
    const store = new MemoryStore({ clock: () => t });
    await once(store, "k", async () => { t = 90; return 1; }, { ttlMs: 100 });
    t = 180;
    expect(await once(store, "k", async () => 2, { ttlMs: 100 })).toBe(1);
    t = 191;
    expect(await once(store, "k", async () => 3, { ttlMs: 100 })).toBe(3);
  });

  it("purge() leaves a running operation's reservation alone", async () => {
    const store = new MemoryStore();
    const running = once(store, "k", () => sleep(40).then(() => 1), { ttlMs: 5 });
    await sleep(20);
    expect((await store.purge()).idempotencyDeleted).toBe(0);
    await running;
  });
});

describe("Outbox", () => {
  it("delivers in parallel up to `concurrency`", async () => {
    const run = async (concurrency: number) => {
      const store = new MemoryStore();
      let active = 0;
      let peak = 0;
      const outbox = new Outbox(store, { concurrency }).on("t", async () => {
        peak = Math.max(peak, ++active);
        await sleep(5);
        active--;
      });
      for (let i = 0; i < 12; i++) await outbox.emit("t", i);
      expect((await outbox.processOnce()).delivered).toBe(12);
      return peak;
    };
    expect(await run(4)).toBe(4);
    expect(await run(1)).toBe(1);
  });

  it("does not deliver messages whose lease ran out while they queued", async () => {
    const store = new MemoryStore();
    let deliveries = 0;
    const worker = () =>
      new Outbox(store, { leaseMs: 100, concurrency: 1 }).on("t", async () => {
        deliveries++;
        await sleep(40);
      });
    const [a, b] = [worker(), worker()];
    for (let i = 0; i < 6; i++) await a.emit("t", i);
    const first = a.processOnce();
    await sleep(130);
    await b.processOnce();
    await first;
    // Only the message in flight as the lease expired may be delivered twice.
    expect(deliveries).toBeLessThanOrEqual(7);
  });

  it("a store failure or throwing hook does not abandon the rest of the batch", async () => {
    const store = new MemoryStore();
    const errors: unknown[] = [];
    const outbox = new Outbox(store, {
      concurrency: 1,
      onError: (e) => errors.push(e),
      onDeadLetter: () => { throw new Error("hook"); },
    }).on("ok", () => {});
    await outbox.emit("unhandled", {}, { maxAttempts: 1 });
    const flaky = await outbox.emit("ok", {});
    await outbox.emit("ok", {});
    const mark = store.outboxMarkDelivered.bind(store);
    store.outboxMarkDelivered = async (id) =>
      id === flaky.id ? Promise.reject(new Error("db down")) : mark(id);

    await expect(outbox.processOnce()).rejects.toThrow("db down");
    expect(errors).toHaveLength(1);
    expect(await store.outboxCounts()).toEqual({ pending: 1, delivered: 1, dead: 1 });
    // A delivered message we failed to record is not charged a failed attempt.
    expect((await store.outboxGet(flaky.id))?.attempts).toBe(0);
  });

  it("dead-letters at once on PermanentError and HTTP 410", async () => {
    const store = new MemoryStore();
    const outbox = new Outbox(store, {
      fetchImpl: async () => new Response(null, { status: 410 }),
    }).on("bad", () => { throw new PermanentError("invalid payload"); });
    await outbox.emit("bad", {});
    await sendWebhook(store, { url: "https://x.test", event: "e", payload: {} });
    expect((await outbox.processOnce()).dead).toBe(2);
  });

  it("waits as long as Retry-After asks, within backoff.maxMs", async () => {
    const attempt = async (retryAfter: string, maxMs?: number) => {
      const store = new MemoryStore({ clock: () => 0 });
      const outbox = new Outbox(store, {
        clock: () => 0,
        backoff: { baseMs: 10, jitter: 0, maxMs },
        fetchImpl: async () => new Response(null, { status: 429, headers: { "retry-after": retryAfter } }),
      });
      const { id } = await sendWebhook(store, { url: "https://x.test", event: "e", payload: {} });
      await outbox.processOnce();
      return (await store.outboxGet(id))!.availableAt;
    };
    expect(await attempt("120")).toBe(120_000);
    expect(await attempt("120", 30_000)).toBe(30_000);
    expect(await attempt("garbage")).toBe(10);
  });

  it("lists and redrives dead letters", async () => {
    const store = new MemoryStore();
    let healthy = false;
    const outbox = new Outbox(store).on("t", () => { if (!healthy) throw new PermanentError("x"); });
    const { id } = await outbox.emit("t", {});
    await outbox.emit("t", {});
    await outbox.processOnce();
    expect((await outbox.deadLetters()).map((m) => m.lastError)).toEqual(Array(2).fill("PermanentError: x"));
    healthy = true;
    expect(await outbox.redrive(id)).toBe(1);
    expect(await outbox.redrive()).toBe(1);
    expect((await outbox.processOnce()).delivered).toBe(2);
  });

  it("wakes up for new messages instead of waiting for the next poll", async () => {
    const store = new MemoryStore();
    const seen: unknown[] = [];
    const outbox = new Outbox(store, { pollIntervalMs: 60_000 }).on("t", (p) => void seen.push(p));
    outbox.start();
    await sleep(30);
    await outbox.emit("t", 1);
    await sendWebhook(store, { url: "https://x.test", event: "e", payload: {}, availableAt: Date.now() + 1e6 });
    await store.transaction((tx) => outbox.emitWithin(tx, "t", 2));
    await sleep(50);
    expect(seen).toEqual([1, 2]);
    await outbox.stop();
  });
});

describe("webhook delivery", () => {
  it("treats a redirect as a failure instead of following it", async () => {
    let followed = false;
    const server = http.createServer((req, res) => {
      if (req.url === "/login") followed = true;
      else res.writeHead(302, { location: "/login" });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const store = new MemoryStore();
    const { id } = await sendWebhook(store, {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
      event: "e",
      payload: {},
    });
    expect((await new Outbox(store).processOnce()).retried).toBe(1);
    expect(followed).toBe(false);
    expect((await store.outboxGet(id))?.lastError).toContain("HTTP 302");
    server.closeAllConnections();
    server.close();
  });

  it("exposes the status on DeliveryError", async () => {
    const errors: unknown[] = [];
    const store = new MemoryStore();
    await sendWebhook(store, { url: "https://x.test", event: "e", payload: {}, maxAttempts: 1 });
    await new Outbox(store, {
      fetchImpl: async () => new Response(null, { status: 404 }),
      onDeadLetter: (_m, e) => errors.push(e),
    }).processOnce();
    expect(errors[0]).toBeInstanceOf(DeliveryError);
    expect((errors[0] as DeliveryError).status).toBe(404);
  });
});

describe("signatures", () => {
  // Example from the Standard Webhooks reference libraries.
  const vector = {
    secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
    body: '{"test": 2432232314}',
    headers: {
      "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
      "Webhook-Timestamp": "1614265330",
      "webhook-signature": "v1,bm9ldHU= v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    },
    nowSec: 1614265330,
  };

  it("verifies the Standard Webhooks reference vector", () => {
    expect(verifyStandardWebhook(vector)).toEqual({
      id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
      timestamp: 1614265330,
    });
    expect(
      verifyStandardWebhook({ ...vector, secret: [generateSecret("standard"), vector.secret] }).id,
    ).toBe("msg_p5jXN8AQM9LWM0D4loKWxJek");
  });

  it("rejects tampering, staleness, and unusable secrets", () => {
    const bad = [
      { body: "{}" },
      { nowSec: vector.nowSec + 301 },
      { headers: { ...vector.headers, "webhook-id": "other" } },
      { headers: {} },
      { secret: "" },
      { secret: [] },
      { secret: "whsec_" },
      { secret: "not base64!" },
    ];
    for (const change of bad) {
      expect(() => verifyStandardWebhook({ ...vector, ...change }), JSON.stringify(change)).toThrow(
        SignatureVerificationError,
      );
    }
  });

  it("verify() accepts rotated secrets and refuses an empty one", () => {
    const header = buildSignatureHeader("old", "b");
    expect(() => verify({ secret: ["new", "old"], body: "b", header })).not.toThrow();
    const forged = buildSignatureHeader("", "b");
    expect(() => verify({ secret: "", body: "b", header: forged })).toThrow(SignatureVerificationError);
  });
});

describe("runWorkflow() sagas", () => {
  it("never moves a rolled-back run forward again", async () => {
    const store = new MemoryStore();
    let ticketing = false;
    const events: string[] = [];
    const run = () =>
      runWorkflow(
        store,
        "b",
        async (wf) => {
          await wf.step("charge", async () => void events.push("charge"), {
            compensate: () => void events.push("refund"),
          });
          await wf.step("ticket", async () => {
            if (!ticketing) throw new Error("offline");
            events.push("ticket");
          });
        },
        { onError: "compensate" },
      );
    await expect(run()).rejects.toThrow("offline");
    ticketing = true;
    await expect(run()).rejects.toThrow(/rolled back.*offline/);
    expect(events).toEqual(["charge", "refund"]);
  });

  it("finishes a failed compensation when the run is repeated", async () => {
    const store = new MemoryStore();
    let refundUp = false;
    let refunds = 0;
    const run = () =>
      runWorkflow(
        store,
        "b",
        async (wf) => {
          await wf.step("charge", async () => 1, {
            compensate: () => {
              if (!refundUp) throw new Error("refund api down");
              refunds++;
            },
          });
          throw new Error("no");
        },
        { onError: "compensate" },
      );
    await expect(run()).rejects.toThrow("compensation");
    refundUp = true;
    await expect(run()).rejects.toThrow();
    await expect(run()).rejects.toThrow();
    expect(refunds).toBe(1);
  });

  it("compensates parallel steps that finish after the failure", async () => {
    const undone: number[] = [];
    await expect(
      runWorkflow(
        new MemoryStore(),
        "p",
        (wf) =>
          Promise.all([
            wf.step("slow", () => sleep(30).then(() => 7), { compensate: (r) => void undone.push(r) }),
            wf.step("bad", async () => Promise.reject(new Error("x"))),
          ]),
        { onError: "compensate" },
      ),
    ).rejects.toThrow("x");
    expect(undone).toEqual([7]);
  });
});
