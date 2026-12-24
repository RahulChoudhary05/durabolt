import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Store } from "../types.js";

export type StoreFactory = () => Promise<Store> | Store;

type Hook = (fn: () => Promise<void>) => unknown;

/**
 * The functions the suite needs from your test framework. Pass the whole module:
 * `import * as vitest from "vitest"`, `import * as test from "node:test"`, or
 * `import * as jest from "@jest/globals"`.
 */
export interface TestRunner {
  describe: (name: string, fn: () => void) => unknown;
  it: (name: string, fn: () => Promise<void>) => unknown;
  beforeAll?: Hook;
  afterAll?: Hook;
  /** `node:test` spelling of `beforeAll`. */
  before?: Hook;
  /** `node:test` spelling of `afterAll`. */
  after?: Hook;
}

export type ConformanceOptions = {
  /** Name for the test suite (e.g. "MemoryStore", "PostgresStore") */
  name: string;
  /** Factory that returns a fresh Store. `migrate()` will be called automatically. */
  factory: StoreFactory;
  /**
   * Your test framework. May be omitted if it exposes `describe`/`it` as globals
   * (Jest, Mocha, or Vitest with `globals: true`).
   */
  runner?: TestRunner;
  /** Override default TTL for idempotency tests (in ms). Default: 60000 */
  idempotencyTtlMs?: number;
};

/** Register a test suite that checks a {@link Store} against the full contract. */
export function conformanceSuite(options: ConformanceOptions) {
  const { name, factory, idempotencyTtlMs: ttl = 60000 } = options;
  const runner = options.runner ?? (globalThis as unknown as Partial<TestRunner>);
  const { describe, it } = runner;
  const beforeAll = runner.beforeAll ?? runner.before;
  const afterAll = runner.afterAll ?? runner.after;
  if (!describe || !it || !beforeAll || !afterAll) {
    throw new Error(
      'conformanceSuite needs a test framework. Pass one, e.g. `import * as vitest from "vitest"` ' +
        "and `conformanceSuite({ runner: vitest, ... })`.",
    );
  }

  describe(`${name} conformance`, () => {
    let store: Store;

    beforeAll(async () => {
      store = await factory();
      await store.migrate();
    });

    afterAll(async () => {
      await store.close();
    });

    describe("idempotency", () => {
      it("reserves, reports pending, completes, and replays a key", async () => {
        const key = randomUUID();
        assert.equal((await store.idempotencyBegin(key, ttl)).status, "new");
        assert.equal((await store.idempotencyBegin(key, ttl)).status, "pending");

        const response = { id: "txn_123", nested: { ok: true } };
        await store.idempotencyComplete(key, response);
        const record = await store.idempotencyGet(key);
        assert.equal(record?.status, "completed");
        assert.deepEqual(record?.response, response);
        assert.deepEqual(await store.idempotencyBegin(key, ttl), { status: "completed", response });
      });

      it("idempotencyFail removes the key", async () => {
        const key = randomUUID();
        await store.idempotencyBegin(key, ttl);
        await store.idempotencyFail(key);
        assert.equal(await store.idempotencyGet(key), null);
      });

      it("expired keys can be reused", async () => {
        const key = randomUUID();
        await store.idempotencyBegin(key, 1);
        await store.idempotencyComplete(key, "old");
        await wait(50);
        assert.equal(await store.idempotencyGet(key), null);
        assert.equal((await store.idempotencyBegin(key, ttl)).status, "new");
      });

      it("grants a contended key to exactly one caller", async () => {
        const key = randomUUID();
        const results = await Promise.all(
          Array.from({ length: 10 }, () => store.idempotencyBegin(key, ttl)),
        );
        assert.equal(results.filter((r) => r.status === "new").length, 1);
      });

      it("reclaims a stale reservation exactly once, and a heartbeat prevents it", async () => {
        const key = randomUUID();
        await store.idempotencyBegin(key, ttl, 300);
        await wait(200);
        await store.idempotencyHeartbeat(key);
        await wait(200);
        assert.equal((await store.idempotencyBegin(key, ttl, 300)).status, "pending");
        await wait(350);
        const results = await Promise.all(
          Array.from({ length: 10 }, () => store.idempotencyBegin(key, ttl, 300)),
        );
        assert.equal(results.filter((r) => r.status === "new").length, 1);
      });

      it("does not let a duplicate start because the ttl is shorter than the operation", async () => {
        const key = randomUUID();
        await store.idempotencyBegin(key, 1, 10_000);
        await wait(20);
        assert.equal((await store.idempotencyBegin(key, 1, 10_000)).status, "pending");
      });

      it("fences off a holder that lost its reservation (if the store issues tokens)", async () => {
        const key = randomUUID();
        const first = await store.idempotencyBegin(key, ttl, 1);
        if (first.status !== "new" || first.token === undefined) return;
        await wait(20);
        const second = await store.idempotencyBegin(key, ttl, 1);
        assert.ok(second.status === "new" && second.token !== first.token);

        await store.idempotencyFail(key, first.token);
        await store.idempotencyComplete(key, "stale", first.token);
        assert.equal((await store.idempotencyGet(key))?.status, "pending");
        await store.idempotencyComplete(key, "fresh", second.token);
        assert.equal((await store.idempotencyGet(key))?.response, "fresh");
      });
    });

    describe("outbox", () => {
      const due = () => Date.now() - 1000;

      it("enqueues a message and returns it", async () => {
        const msg = await store.outboxEnqueue({ topic: "test-topic", payload: { hello: "world" } });
        assert.ok(msg.id);
        assert.equal(msg.topic, "test-topic");
        assert.deepEqual(msg.payload, { hello: "world" });
        assert.equal(msg.status, "pending");
      });

      it("de-duplicates by id, inside and outside a transaction", async () => {
        const id = randomUUID();
        await store.transaction(async (tx) => {
          await store.outboxEnqueue({ id, topic: "dup", payload: 1 }, tx);
          assert.equal((await store.outboxEnqueue({ id, topic: "dup", payload: 2 }, tx)).payload, 1);
        });
        await store.outboxMarkDelivered(id);
        const again = await store.outboxEnqueue({ id, topic: "dup", payload: 3 });
        assert.equal(again.status, "delivered");
        assert.equal(again.payload, 1);
      });

      it("discards messages enqueued in a transaction that rolls back", async () => {
        const id = randomUUID();
        await assert.rejects(
          store.transaction(async (tx) => {
            await store.outboxEnqueue({ id, topic: "rollback", payload: {} }, tx);
            throw new Error("roll back");
          }),
        );
        assert.equal(await store.outboxGet(id), null);
      });

      it("claims due messages only, and hides them while leased", async () => {
        const msg = await store.outboxEnqueue({ topic: "claim", payload: {}, availableAt: due() });
        const later = await store.outboxEnqueue({
          topic: "claim",
          payload: {},
          availableAt: Date.now() + 60_000,
        });
        const first = (await store.outboxClaim(100, Date.now(), 60_000)).map((m) => m.id);
        assert.ok(first.includes(msg.id));
        assert.ok(!first.includes(later.id));
        const second = (await store.outboxClaim(100, Date.now(), 60_000)).map((m) => m.id);
        assert.ok(!second.includes(msg.id));
      });

      it("never hands one message to two concurrent claimers", async () => {
        await Promise.all(
          Array.from({ length: 20 }, () =>
            store.outboxEnqueue({ topic: "race", payload: {}, availableAt: due() }),
          ),
        );
        const claims = await Promise.all(
          Array.from({ length: 8 }, () => store.outboxClaim(5, Date.now(), 60_000)),
        );
        const ids = claims.flat().map((m) => m.id);
        assert.equal(new Set(ids).size, ids.length);
      });

      it("reschedules a failed message", async () => {
        const msg = await store.outboxEnqueue({ topic: "retry", payload: {}, availableAt: due() });
        await store.outboxReschedule(msg.id, 1, Date.now() + 10_000, "HTTP 500");
        const stored = await store.outboxGet(msg.id);
        assert.equal(stored?.attempts, 1);
        assert.equal(stored?.status, "pending");
        assert.equal(stored?.lastError, "HTTP 500");
        assert.ok(stored.availableAt > Date.now());
      });

      it("never revives a delivered message", async () => {
        const msg = await store.outboxEnqueue({ topic: "late", payload: {} });
        await store.outboxMarkDelivered(msg.id);
        await store.outboxReschedule(msg.id, 1, Date.now(), "late failure");
        await store.outboxMarkDead(msg.id, 1, "late failure");
        assert.equal((await store.outboxGet(msg.id))?.status, "delivered");
      });

      it("ignores a failure reported under an expired lease", async () => {
        const msg = await store.outboxEnqueue({ topic: "lease", payload: {}, availableAt: due() });
        await store.outboxMarkDead(msg.id, 9, "stale worker", msg.availableAt - 1);
        await store.outboxReschedule(msg.id, 9, 0, "stale worker", msg.availableAt - 1);
        const stored = await store.outboxGet(msg.id);
        assert.equal(stored?.status, "pending");
        assert.equal(stored?.attempts, 0);
      });

      it("dead-letters a message and counts every status", async () => {
        const before = await store.outboxCounts();
        await store.outboxEnqueue({ topic: "count", payload: {} });
        const delivered = await store.outboxEnqueue({ topic: "count", payload: {} });
        await store.outboxMarkDelivered(delivered.id);
        const dead = await store.outboxEnqueue({ topic: "count", payload: {} });
        await store.outboxMarkDead(dead.id, 3, "Max retries exceeded");

        const stored = await store.outboxGet(dead.id);
        assert.equal(stored?.status, "dead");
        assert.equal(stored?.attempts, 3);
        assert.equal(stored?.lastError, "Max retries exceeded");
        assert.deepEqual(await store.outboxCounts(), {
          pending: before.pending + 1,
          delivered: before.delivered + 1,
          dead: before.dead + 1,
        });
      });

      it("lists and redrives dead messages (if supported)", async () => {
        if (!store.outboxList || !store.outboxRedrive) return;
        const msg = await store.outboxEnqueue({ topic: "redrive", payload: {} });
        await store.outboxMarkDead(msg.id, 5, "boom");
        const dead = await store.outboxList({ status: "dead", limit: 100 });
        assert.ok(dead.some((m) => m.id === msg.id));
        assert.equal(await store.outboxRedrive([msg.id]), 1);
        assert.equal(await store.outboxRedrive([msg.id]), 0);
        const stored = await store.outboxGet(msg.id);
        assert.equal(stored?.status, "pending");
        assert.equal(stored?.attempts, 0);
      });
    });
  });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
