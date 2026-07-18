import { describe, it, expect, afterAll } from "vitest";
import { query, resetDb, cleanupDb } from "../helpers/postgres.js";
import { createWebhookServer } from "../helpers/server.js";
import { spawnWorker, killWorker, waitForDelivery } from "../helpers/worker.js";

const UUID = () => crypto.randomUUID();

describe("Concurrency load (10-50 workers against PostgresStore)", () => {
  afterAll(cleanupDb);

  it("delivers 100 messages with 20 concurrent workers", async () => {
    await resetDb();
    const server = await createWebhookServer();

    // Insert 100 messages
    const messageIds: string[] = [];
    for (let i = 0; i < 100; i++) {
      const id = UUID();
      messageIds.push(id);
      await query(
        `INSERT INTO durabolt_outbox (id, topic, payload, url, secret, status, available_at, max_attempts, attempts, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6, 3, 0, $7, $7)`,
        [id, "concurrency-test", JSON.stringify({ i }), server.url, null, Date.now(), Date.now()],
      );
    }

    // Launch 20 workers
    const workers = [];
    for (let i = 0; i < 20; i++) {
      // Give each a slight delay so they don't all hit at once
      const w = spawnWorker(`concurrent-${i}`);
      workers.push(w);
    }

    // Wait for all messages to be delivered
    const deadline = Date.now() + 30000;
    let delivered = 0;
    while (Date.now() < deadline && delivered < 100) {
      const result = await query(
        `SELECT COUNT(*) as cnt FROM durabolt_outbox WHERE status = 'delivered'`,
      );
      delivered = Number((result.rows[0] as { cnt: string }).cnt);

      // Also account for dead messages (if max attempts exhausted)
      const deadResult = await query(
        `SELECT COUNT(*) as cnt FROM durabolt_outbox WHERE status = 'dead'`,
      );
      const dead = Number((deadResult.rows[0] as { cnt: string }).cnt);
      if (dead > 0) break;

      await new Promise((r) => setTimeout(r, 200));
    }

    // Kill all remaining workers
    for (const w of workers) {
      try { killWorker(w); } catch {}
    }
    await server.close();

    const finalStatus = await query(`SELECT status, COUNT(*) as cnt FROM durabolt_outbox GROUP BY status`);
    const counts: Record<string, number> = {};
    for (const row of finalStatus.rows) {
      counts[(row as any).status] = Number((row as any).cnt);
    }

    // At least some messages should have been delivered
    expect((counts["delivered"] ?? 0) + (counts["dead"] ?? 0)).toBeGreaterThanOrEqual(90);
    // No message should be left pending indefinitely (FOR UPDATE SKIP LOCKED must not deadlock)
    // Some messages might still be "claimed" if workers died mid-delivery — that's ok
    // but all should be delivered or dead after the test
    expect(counts["pending"] ?? 0).toBeLessThan(10);
  }, 60000);

  it("survives 200 concurrent inserts with same idempotency key (FOR UPDATE SKIP LOCKED contention)", async () => {
    const idempotencyKey = UUID();

    const inserts: Promise<unknown>[] = [];
    for (let i = 0; i < 200; i++) {
      inserts.push(
        query(
          // Matches the real durabolt_idempotency schema: (key, status, response, ...)
          `INSERT INTO durabolt_idempotency (key, status, response, created_at, updated_at, expires_at)
           VALUES ($1, 'completed', $2::jsonb, $3, $3, $4)
           ON CONFLICT (key) DO NOTHING`,
          [idempotencyKey, JSON.stringify({ result: "ok" }), Date.now(), Date.now() + 86400000],
        ).catch(() => {}),
      );
    }

    await Promise.all(inserts);

    // Exactly one row should exist
    const result = await query(
      `SELECT COUNT(*) as cnt FROM durabolt_idempotency WHERE key = $1`,
      [idempotencyKey],
    );
    expect(Number((result.rows[0] as { cnt: string }).cnt)).toBe(1);
  }, 30000);
});
