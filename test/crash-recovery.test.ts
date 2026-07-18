import { describe, it, expect } from "vitest";
import { MemoryStore, once } from "../src/index.js";

describe("idempotency crash recovery (stale-pending reclaim)", () => {
  it("reclaims a pending reservation whose holder went silent past the stale window", async () => {
    let t = 1000;
    const store = new MemoryStore({ clock: () => t });

    // A holder reserves the key, then "crashes" (never completes or fails).
    const first = await store.idempotencyBegin("k", 24 * 60 * 60 * 1000, 30_000);
    expect(first.status).toBe("new");

    // Within the stale window, the key is still owned — a duplicate must wait.
    t = 1000 + 20_000;
    expect((await store.idempotencyBegin("k", 24 * 60 * 60 * 1000, 30_000)).status).toBe(
      "pending",
    );

    // Past the stale window with no heartbeat, the next caller reclaims it.
    t = 1000 + 31_000;
    expect((await store.idempotencyBegin("k", 24 * 60 * 60 * 1000, 30_000)).status).toBe(
      "new",
    );
  });

  it("a heartbeat keeps a slow-but-alive reservation from being reclaimed", async () => {
    let t = 1000;
    const store = new MemoryStore({ clock: () => t });

    await store.idempotencyBegin("slow", 24 * 60 * 60 * 1000, 30_000);

    // Operation is still running at t+25s and heartbeats.
    t = 1000 + 25_000;
    await store.idempotencyHeartbeat("slow");

    // At t+40s (35s after begin, but only 15s after the heartbeat) it is NOT stale.
    t = 1000 + 40_000;
    expect((await store.idempotencyBegin("slow", 24 * 60 * 60 * 1000, 30_000)).status).toBe(
      "pending",
    );
  });

  it("reclaim is disabled when staleAfterMs is omitted (backwards-compatible)", async () => {
    let t = 1000;
    const store = new MemoryStore({ clock: () => t });

    await store.idempotencyBegin("nogc", 24 * 60 * 60 * 1000);
    t = 1000 + 10 * 60 * 60 * 1000; // 10 hours later, well past any stale window
    // No staleAfterMs → still pending (blocks until TTL), preserving old behavior.
    expect((await store.idempotencyBegin("nogc", 24 * 60 * 60 * 1000)).status).toBe(
      "pending",
    );
  });

  it("once() recovers a crashed holder's key so a later retry can run", async () => {
    let t = 1000;
    const store = new MemoryStore({ clock: () => t });

    // Simulate a crashed holder: reserve the key and never resolve it.
    await store.idempotencyBegin("charge:42", 24 * 60 * 60 * 1000, 30_000);

    // A retry after the stale window runs the operation instead of blocking 24h.
    t = 1000 + 31_000;
    let calls = 0;
    const result = await once(
      store,
      "charge:42",
      async () => ({ charged: ++calls }),
      { staleAfterMs: 30_000 },
    );

    expect(result).toEqual({ charged: 1 });
    expect(calls).toBe(1);
  });
});

describe("purge()", () => {
  it("removes old delivered outbox rows and expired idempotency records", async () => {
    let t = 1000;
    const store = new MemoryStore({ clock: () => t });

    // A delivered message and a short-TTL idempotency record.
    const msg = await store.outboxEnqueue({ topic: "t", payload: {} });
    await store.outboxMarkDelivered(msg.id);
    await store.idempotencyBegin("old-key", 1000);

    // Advance past the delivered-retention window and the idempotency TTL.
    t = 1000 + 60_000;

    const result = await store.purge({
      deliveredOlderThanMs: 10_000,
      expiredIdempotency: true,
    });

    expect(result.outboxDeleted).toBe(1);
    expect(result.idempotencyDeleted).toBe(1);
    expect(await store.outboxGet(msg.id)).toBeNull();
    expect((await store.outboxCounts()).delivered).toBe(0);
  });

  it("never purges dead-lettered messages", async () => {
    let t = 1000;
    const store = new MemoryStore({ clock: () => t });

    const dead = await store.outboxEnqueue({ topic: "t", payload: {}, maxAttempts: 1 });
    await store.outboxMarkDead(dead.id, 1, "boom");

    t = 1000 + 10 * 60 * 60 * 1000;
    await store.purge({ deliveredOlderThanMs: 1000 });

    expect((await store.outboxGet(dead.id))?.status).toBe("dead");
  });
});
