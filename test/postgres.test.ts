/** Runs against a real Postgres when TEST_DATABASE_URL is set; skipped otherwise. */
import * as vitest from "vitest";
import pg from "pg";
import { conformanceSuite } from "../src/conformance/index.js";
import { once, Outbox } from "../src/index.js";
import { PostgresStore, type PostgresStoreOptions } from "../src/stores/postgres.js";

const { afterAll, beforeAll, describe, expect, it } = vitest;
// Deliberately not DATABASE_URL: these tests write to, and truncate, the tables.
const connectionString = process.env.TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (!connectionString) {
  describe.skip("PostgresStore (set TEST_DATABASE_URL to run)", () => it("skipped", () => {}));
} else {
  const open: PostgresStore[] = [];
  const connect = (options: PostgresStoreOptions = {}) => {
    const store = new PostgresStore({ connectionString, ...options });
    open.push(store);
    return store;
  };

  conformanceSuite({
    name: "PostgresStore",
    factory: () => new PostgresStore({ connectionString }),
    runner: vitest,
  });

  describe("PostgresStore", () => {
    let store: PostgresStore;
    beforeAll(async () => {
      store = connect();
      await store.migrate();
    });
    afterAll(() => Promise.all(open.map((s) => s.close())));

    it("survives many instances migrating an empty database at once", async () => {
      const schema = `migrate_${Date.now()}`;
      const admin = new pg.Client({ connectionString });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema}`);
      const stores = Array.from({ length: 8 }, () =>
        connect({ poolConfig: { options: `-c search_path=${schema}` } }),
      );
      await Promise.all(stores.map((s) => s.outboxCounts().catch(() => undefined)));
      await Promise.all(stores.map((s) => s.migrate()));
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });

    it("once() runs once across processes contending for a key", async () => {
      const a = connect();
      const b = connect();
      const key = crypto.randomUUID();
      let calls = 0;
      const run = (s: PostgresStore) => once(s, key, () => sleep(60).then(() => ({ n: ++calls })));
      const results = await Promise.all([a, b, a, b, a, b].map(run));
      expect(results).toEqual(Array(6).fill({ n: 1 }));
    });

    it("enqueues inside a transaction opened on a plain pg client", async () => {
      const client = new pg.Client({ connectionString });
      await client.connect();
      const outbox = new Outbox(store);
      const [kept, dropped] = [crypto.randomUUID(), crypto.randomUUID()];
      await client.query("BEGIN");
      await outbox.emitWithin(client, "t", {}, { id: kept });
      expect(await store.outboxGet(kept)).toBeNull(); // not visible before commit
      await client.query("COMMIT");
      await client.query("BEGIN");
      await outbox.emitWithin(client, "t", {}, { id: dropped });
      await client.query("ROLLBACK");
      await client.end();
      expect(await store.outboxGet(kept)).not.toBeNull();
      expect(await store.outboxGet(dropped)).toBeNull();
    });

    it("claims oldest-due first", async () => {
      const topic = crypto.randomUUID();
      for (const offset of [3, 1, 2]) {
        await store.outboxEnqueue({ topic, payload: offset, availableAt: offset });
      }
      const claimed = await store.outboxClaim(1000, Date.now(), 60_000);
      expect(claimed.filter((m) => m.topic === topic).map((m) => m.payload)).toEqual([1, 2, 3]);
    });

    it("survives the server dropping its idle connections", async () => {
      const errors: Error[] = [];
      const name = `victim_${Date.now()}`;
      const victim = connect({
        poolConfig: { application_name: name },
        onPoolError: (e) => errors.push(e),
      });
      await victim.outboxCounts();
      const admin = new pg.Client({ connectionString });
      await admin.connect();
      await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1", [name]);
      await admin.end();
      await vitest.vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
      await victim.outboxCounts(); // reconnected
    });

    it("notify: delivers across processes without waiting for a poll, and only after commit", async () => {
      const producer = connect({ notify: true });
      const consumer = connect({ notify: true });
      const topic = crypto.randomUUID();
      const seen: unknown[] = [];
      const worker = new Outbox(consumer, { pollIntervalMs: 60_000, batchSize: 1000 }).on(topic, (p) => void seen.push(p));
      worker.start();
      await sleep(300);
      await producer.outboxEnqueue({ topic, payload: 1 });
      await vitest.vi.waitFor(() => expect(seen).toEqual([1]), { timeout: 2000 });
      await producer.transaction(async (tx) => {
        await producer.outboxEnqueue({ topic, payload: 2 }, tx);
        await sleep(100);
        expect(seen).toEqual([1]);
      });
      await vitest.vi.waitFor(() => expect(seen).toEqual([1, 2]), { timeout: 2000 });
      await worker.stop();
    });
  });
}
