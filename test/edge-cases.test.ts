import { describe, it, expect } from "vitest";
import {
  MemoryStore,
  Outbox,
  once,
  sendWebhook,
  generateSecret,
  buildSignatureHeader,
  parseSignatureHeader,
  verify,
  SignatureVerificationError,
  NoHandlerError,
} from "../src/index.js";

describe("idempotency edge cases", () => {
  it("allows reuse after TTL expiry with null TTL (never expires)", async () => {
    let t = 1000;
    const store = new MemoryStore({ clock: () => t });
    let calls = 0;
    const run = () => once(store, "null-ttl", async () => ++calls, { ttlMs: null });

    const a = await run();
    expect(a).toBe(1);

    t = 9999999999999; // far future
    const b = await run();
    expect(b).toBe(1); // still cached — null TTL means never expire
    expect(calls).toBe(1);
  });

  it("idempotencyGet on non-existent key returns null", async () => {
    const store = new MemoryStore();
    const result = await store.idempotencyGet("nonexistent");
    expect(result).toBeNull();
  });

  it("once with waitForPendingMs=0 throws immediately if key is pending", async () => {
    const store = new MemoryStore();
    await store.idempotencyBegin("immediate-timeout", 60000);

    await expect(
      once(store, "immediate-timeout", async () => "never", { waitForPendingMs: 0 }),
    ).rejects.toThrow();
  });
});

describe("outbox edge cases", () => {
  it("processes zero messages when queue is empty", async () => {
    const store = new MemoryStore();
    const outbox = new Outbox(store);
    const result = await outbox.processOnce();
    expect(result).toEqual({ claimed: 0, delivered: 0, retried: 0, dead: 0 });
  });

  it("schedules delivery at a future availableAt time", async () => {
    const store = new MemoryStore();
    const outbox = new Outbox(store);
    const delivered: unknown[] = [];
    outbox.on("future", async (p) => { delivered.push(p); });

    await outbox.emit("future", { scheduled: true }, { availableAt: Date.now() + 86400000 });

    // Should not be claimable now
    const resultNow = await outbox.processOnce();
    expect(resultNow.claimed).toBe(0);
    expect(delivered).toHaveLength(0);
  });

  it("enqueues with custom id and returns same id on dedup", async () => {
    const store = new MemoryStore();
    const id = "my-custom-id-42";

    const msg1 = await store.outboxEnqueue({ topic: "dedup", payload: { v: 1 }, id });
    const msg2 = await store.outboxEnqueue({ topic: "dedup", payload: { v: 2 }, id });

    expect(msg1.id).toBe(id);
    expect(msg2.id).toBe(id);
    // Both return a message (MemoryStore overwrites, but PostgresStore uses ON CONFLICT DO NOTHING)
    // The key behavior: same id returns without error, and id is always the same
  });

  it("dead-letters message with no handler after maxAttempts", async () => {
    let t = 0;
    const store = new MemoryStore({ clock: () => t });
    const outbox = new Outbox(store, { clock: () => t, backoff: { baseMs: 1, jitter: 0 } });

    await outbox.emit("unregistered-topic", { x: 1 }, { maxAttempts: 1 });
    // No handler registered — should dead-letter immediately on first delivery

    const result = await outbox.processOnce();
    expect(result.dead).toBe(1);
  });

  it("handles non-Error throw from handler gracefully", async () => {
    let t = 0;
    const store = new MemoryStore({ clock: () => t });
    const outbox = new Outbox(store, { clock: () => t, backoff: { baseMs: 10, jitter: 0 } });
    outbox.on("strings", async () => {
      throw "string-error"; // not an Error
    });

    const msg = await outbox.emit("strings", {}, { maxAttempts: 2 });
    await outbox.processOnce();
    t += 100000;
    await outbox.processOnce();

    const retrieved = await store.outboxGet(msg.id);
    expect(retrieved!.status).toBe("dead");
    expect(retrieved!.lastError).toContain("string-error");
  });

  it("stop() prevents background loop from claiming new messages", async () => {
    const store = new MemoryStore();
    const outbox = new Outbox(store, { pollIntervalMs: 5 });
    let delivered = 0;
    outbox.on("stop", async () => { delivered++; });

    outbox.start();
    await outbox.stop();

    // After stop, emit a message — the background loop should NOT claim it
    await outbox.emit("stop", {});
    await new Promise((r) => setTimeout(r, 50));

    // Manually process — this should work
    const result = await outbox.processOnce();
    expect(result.delivered).toBe(1);
    expect(delivered).toBe(1);
  });
});

describe("webhook edge cases", () => {
  it("signs and verifies with empty body", () => {
    const secret = generateSecret();
    const header = buildSignatureHeader(secret, "", 1000);
    expect(() => verify({ secret, body: "", header, nowSec: 1000 })).not.toThrow();
  });

  it("verifies at exact tolerance boundary (not expired)", () => {
    const secret = "s";
    const body = "hello";
    const header = buildSignatureHeader(secret, body, 1000);
    // Exactly at the tolerance boundary (1000 + 300 = 1300)
    expect(() => verify({ secret, body, header, nowSec: 1300, toleranceSec: 300 })).not.toThrow();
    // One second past boundary
    expect(() => verify({ secret, body, header, nowSec: 1301, toleranceSec: 300 })).toThrow(SignatureVerificationError);
  });

  it("verifies with a timestamp in the past (within tolerance)", () => {
    const secret = "s";
    const body = "hello";
    const header = buildSignatureHeader(secret, body, 500);
    expect(() => verify({ secret, body, header, nowSec: 700, toleranceSec: 300 })).not.toThrow();
    // And in the future (unusual but valid within tolerance)
    const futureHeader = buildSignatureHeader(secret, body, 1000);
    expect(() => verify({ secret, body: "hello", header: futureHeader, nowSec: 800, toleranceSec: 300 })).not.toThrow();
  });

  it("parses malformed headers gracefully", () => {
    expect(parseSignatureHeader("")).toBeNull();
    expect(parseSignatureHeader("garbage")).toBeNull();
    expect(parseSignatureHeader("t=,v1=")).toBeNull();
    expect(parseSignatureHeader("t=abc,v1=def")).toBeNull(); // NaN timestamp
    expect(parseSignatureHeader("t=1000")).toBeNull(); // missing v1
    expect(parseSignatureHeader("v1=abc123")).toBeNull(); // missing t
    const parsed = parseSignatureHeader("t=1000,v1=abc123");
    expect(parsed).toEqual({ timestamp: 1000, signature: "abc123" });
  });

  it("deliverWebhook times out on hanging endpoint", async () => {
    const { deliverWebhook } = await import("../src/webhooks.js");

    // Create a server that never responds
    const server = await new Promise<{ port: number; close: () => void }>((resolve) => {
      const s = require("node:http").createServer(() => {
        // Never respond
      });
      s.listen(0, "127.0.0.1", () => {
        resolve({ port: s.address().port, close: () => s.close() });
      });
    });

    const message = {
      id: "timeout-test",
      topic: "webhook",
      payload: { x: 1 },
      headers: {},
      status: "pending" as const,
      attempts: 0,
      maxAttempts: 3,
      availableAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastError: null,
      url: `http://127.0.0.1:${server.port}`,
      secret: "test-secret",
    };

    await expect(
      deliverWebhook(message, { timeoutMs: 100 }),
    ).rejects.toThrow();

    server.close();
  });
});

describe("store edge cases", () => {
  it("MemoryStore counts are correct with empty and non-empty states", async () => {
    const store = new MemoryStore();
    expect(await store.outboxCounts()).toEqual({ pending: 0, delivered: 0, dead: 0 });

    await store.outboxEnqueue({ topic: "a", payload: {} });
    expect((await store.outboxCounts()).pending).toBe(1);

    const msg = await store.outboxEnqueue({ topic: "b", payload: {}, availableAt: Date.now() - 1000 });
    await store.outboxMarkDelivered(msg.id);
    expect((await store.outboxCounts()).delivered).toBe(1);
    expect((await store.outboxCounts()).pending).toBe(1);
  });

  it("MemoryStore enforces singleton store via same Map", async () => {
    // Two MemoryStore instances with the same seed are independent
    const s1 = new MemoryStore();
    const s2 = new MemoryStore();

    await s1.outboxEnqueue({ topic: "t", payload: {} });
    expect((await s1.outboxCounts()).pending).toBe(1);
    expect((await s2.outboxCounts()).pending).toBe(0);
  });
});
