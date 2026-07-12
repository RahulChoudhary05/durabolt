import type { Store } from "../types.js";
import type { PostgresStore } from "../stores/postgres.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

export type StoreFactory = () => Promise<Store> | Store;

type ConformanceOptions = {
  /** Name for the test suite (e.g. "MemoryStore", "PostgresStore") */
  name: string;
  /** Factory that returns a fresh Store. `migrate()` will be called automatically. */
  factory: StoreFactory;
  /** Override default TTL for idempotency tests (in ms). Default: 60000 */
  idempotencyTtlMs?: number;
};

export function conformanceSuite(options: ConformanceOptions) {
  const { name, factory, idempotencyTtlMs = 60000 } = options;

  describe(`${name} conformance`, () => {
    let store: Store;

    beforeAll(async () => {
      store = await factory();
      if (typeof (store as PostgresStore).migrate === "function") {
        await (store as any).migrate();
      }
    });

    afterAll(async () => {
      await store.close();
    });

    describe("idempotency", () => {
      const KEY = crypto.randomUUID();

      it("idempotencyBegin returns 'new' on first call", async () => {
        const result = await store.idempotencyBegin(KEY, idempotencyTtlMs);
        expect(result.status).toBe("new");
      });

      it("idempotencyBegin returns 'pending' for duplicate call", async () => {
        const result = await store.idempotencyBegin(KEY, idempotencyTtlMs);
        expect(result.status).toBe("pending");
      });

      it("idempotencyComplete stores the response", async () => {
        const response = { id: "txn_123", status: "succeeded" };
        await store.idempotencyComplete(KEY, response);

        const record = await store.idempotencyGet(KEY);
        expect(record).not.toBeNull();
        expect(record!.status).toBe("completed");
        expect(record!.response).toEqual(response);
      });

      it("idempotencyBegin returns 'completed' after complete", async () => {
        const result = await store.idempotencyBegin(KEY, idempotencyTtlMs);
        expect(result.status).toBe("completed");
        if (result.status === "completed") {
          expect(result.response).toEqual({ id: "txn_123", status: "succeeded" });
        }
      });

      it("idempotencyFail removes the key", async () => {
        const failKey = crypto.randomUUID();
        await store.idempotencyBegin(failKey, idempotencyTtlMs);
        await store.idempotencyFail(failKey);

        const record = await store.idempotencyGet(failKey);
        expect(record).toBeNull();
      });

      it("expired keys can be reused", async () => {
        const expireKey = crypto.randomUUID();
        // Use a very short TTL
        await store.idempotencyBegin(expireKey, 1);
        // Wait for expiry
        await new Promise((r) => setTimeout(r, 50));

        const result = await store.idempotencyBegin(expireKey, idempotencyTtlMs);
        // Should be 'new' again since the old one expired
        expect(result.status).toBe("new");
      });

      it("handles concurrent idempotencyBegin with same key (ON CONFLICT DO NOTHING)", async () => {
        const concurrentKey = crypto.randomUUID();
        const results = await Promise.all(
          Array.from({ length: 10 }, () => store.idempotencyBegin(concurrentKey, idempotencyTtlMs)),
        );
        const newCount = results.filter((r) => r.status === "new").length;
        expect(newCount).toBe(1);
      });
    });

    describe("outbox", () => {
      it("enqueues a message and returns it", async () => {
        const msg = await store.outboxEnqueue({
          topic: "test-topic",
          payload: { hello: "world" },
        });
        expect(msg.id).toBeDefined();
        expect(msg.topic).toBe("test-topic");
        expect(msg.payload).toEqual({ hello: "world" });
        expect(msg.status).toBe("pending");
      });

      it("claims a due message", async () => {
        const msg = await store.outboxEnqueue({
          topic: "claim-test",
          payload: { n: 1 },
          availableAt: Date.now() - 1000,
        });

        const claimed = await store.outboxClaim(10, Date.now(), 60000);
        const claimedIds = claimed.map((r) => r.id);
        expect(claimedIds).toContain(msg.id);
      });

      it("does NOT claim a message that is not yet due", async () => {
        await store.outboxEnqueue({
          topic: "future-test",
          payload: {},
          availableAt: Date.now() + 60000,
        });

        const claimed = await store.outboxClaim(10, Date.now(), 60000);
        const futureClaims = claimed.filter(
          (r) => r.topic === "future-test",
        );
        expect(futureClaims.length).toBe(0);
      });

      it("marks message as delivered", async () => {
        const msg = await store.outboxEnqueue({
          topic: "deliver-test",
          payload: {},
          availableAt: Date.now() - 1000,
        });

        await store.outboxMarkDelivered(msg.id);

        const retrieved = await store.outboxGet(msg.id);
        expect(retrieved!.status).toBe("delivered");
      });

      it("reschedules a failed message", async () => {
        const msg = await store.outboxEnqueue({
          topic: "reschedule-test",
          payload: {},
          availableAt: Date.now() - 1000,
        });

        await store.outboxReschedule(
          msg.id,
          1,
          Date.now() + 10000,
          "HTTP 500",
        );

        const retrieved = await store.outboxGet(msg.id);
        expect(retrieved!.attempts).toBe(1);
        expect(retrieved!.status).toBe("pending");
        expect(retrieved!.lastError).toBe("HTTP 500");
        // availableAt should be in the future
        expect(retrieved!.availableAt).toBeGreaterThan(Date.now());
      });

      it("marks message as dead after exhaustion", async () => {
        const msg = await store.outboxEnqueue({
          topic: "dead-test",
          payload: {},
          maxAttempts: 3,
          availableAt: Date.now() - 1000,
        });

        await store.outboxMarkDead(msg.id, 3, "Max retries exceeded");

        const retrieved = await store.outboxGet(msg.id);
        expect(retrieved!.status).toBe("dead");
        expect(retrieved!.attempts).toBe(3);
        expect(retrieved!.lastError).toBe("Max retries exceeded");
      });

      it("counts all statuses correctly", async () => {
        const before = await store.outboxCounts();

        // Add pending
        await store.outboxEnqueue({ topic: "count", payload: {}, availableAt: Date.now() - 1000 });
        // Add delivered
        const dMsg = await store.outboxEnqueue({ topic: "count", payload: {}, availableAt: Date.now() - 1000 });
        await store.outboxMarkDelivered(dMsg.id);
        // Add dead
        const deadMsg = await store.outboxEnqueue({ topic: "count", payload: {}, maxAttempts: 1, availableAt: Date.now() - 1000 });
        await store.outboxMarkDead(deadMsg.id, 1, "dead");

        const after = await store.outboxCounts();
        expect(after.pending).toBeGreaterThanOrEqual(before.pending + 1);
        expect(after.delivered).toBeGreaterThanOrEqual(before.delivered + 1);
        expect(after.dead).toBeGreaterThanOrEqual(before.dead + 1);
      });
    });
  });
}
