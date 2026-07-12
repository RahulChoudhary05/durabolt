import { describe, it, expect } from "vitest";
import { MemoryStore, Outbox } from "../src/index.js";

describe("Outbox", () => {
  it("delivers a message to its topic handler", async () => {
    const store = new MemoryStore();
    const outbox = new Outbox(store);
    const received: unknown[] = [];
    outbox.on("greeting", async (payload) => {
      received.push(payload);
    });

    await outbox.emit("greeting", { hi: "there" });
    const result = await outbox.processOnce();

    expect(result.delivered).toBe(1);
    expect(received).toEqual([{ hi: "there" }]);
    expect((await store.outboxCounts()).delivered).toBe(1);
  });

  it("retries a failing handler and dead-letters after maxAttempts", async () => {
    let t = 0;
    const store = new MemoryStore({ clock: () => t });
    const deadIds: string[] = [];
    const outbox = new Outbox(store, {
      clock: () => t,
      backoff: { baseMs: 10, jitter: 0 },
      onDeadLetter: (m) => deadIds.push(m.id),
    });
    outbox.on("x", async () => {
      throw new Error("nope");
    });

    await outbox.emit("x", {}, { maxAttempts: 3 });

    let r = await outbox.processOnce();
    expect(r.retried).toBe(1);

    t += 1_000_000; // past backoff + lease
    r = await outbox.processOnce();
    expect(r.retried).toBe(1);

    t += 1_000_000;
    r = await outbox.processOnce();
    expect(r.dead).toBe(1);

    expect(deadIds).toHaveLength(1);
    expect((await store.outboxCounts()).dead).toBe(1);
  });

  it("does not enqueue when the surrounding transaction throws (no dual-write)", async () => {
    const store = new MemoryStore();
    const outbox = new Outbox(store);

    await expect(
      store.transaction(async (tx) => {
        await outbox.emitWithin(tx, "t", { a: 1 });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");

    expect((await store.outboxCounts()).pending).toBe(0);
  });

  it("commits the enqueue when the transaction succeeds", async () => {
    const store = new MemoryStore();
    const outbox = new Outbox(store);

    await store.transaction(async (tx) => {
      await outbox.emitWithin(tx, "t", { a: 1 });
    });

    expect((await store.outboxCounts()).pending).toBe(1);
  });

  it("leases claimed messages so a second claim in the same window sees nothing", async () => {
    let t = 0;
    const store = new MemoryStore({ clock: () => t });
    await store.outboxEnqueue({ topic: "t", payload: {} });

    const first = await store.outboxClaim(10, t, 30_000);
    const second = await store.outboxClaim(10, t, 30_000);

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0); // hidden by the lease
  });
});
