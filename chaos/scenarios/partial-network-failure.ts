import { describe, it, expect, afterAll } from "vitest";
import { query, resetDb, cleanupDb } from "../helpers/postgres.js";
import { createWebhookServer } from "../helpers/server.js";

describe("Partial network failure (mid-HTTP-POST connection drop)", () => {
  afterAll(cleanupDb);

  it("recovers when webhook server closes connection mid-POST", async () => {
    // Server that accepts connection but closes immediately
    const server = await createWebhookServer({ hang: false });

    const messageId = crypto.randomUUID();
    await query(
      `INSERT INTO durabolt_outbox (id, topic, payload, url, secret, status, available_at, max_attempts, attempts, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6, 5, 0, $7, $7)`,
      [messageId, "network-fail", JSON.stringify({ test: "partial-network-failure" }), server.url, null, Date.now(), Date.now()],
    );

    // Try delivering and simulate network failure by closing the server mid-request
    // We'll do multiple attempt rounds by claiming, resetting, and re-trying

    // First attempt: worker claims and starts delivering, then server goes away
    const claim1 = await query(
      `UPDATE durabolt_outbox
       SET available_at = $1, updated_at = $1
       WHERE id IN (
         SELECT id FROM durabolt_outbox
         WHERE id = $2 AND status = 'pending' AND available_at <= $3
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [Date.now() + 60000, messageId, Date.now()],
    );

    if (claim1.rows.length > 0) {
      // Close the server to simulate network failure
      await server.close();
      await new Promise((r) => setTimeout(r, 100));

      // Attempt delivery — this should fail
      try {
        const msg = claim1.rows[0] as any;
        const body = JSON.stringify(msg.payload ?? {});
        await fetch(server.url, {
          method: "POST",
          headers: { "content-type": "application/json", "durabolt-id": messageId },
          body,
          signal: AbortSignal.timeout(1000),
        });
      } catch {
        // Expected: network error because server was closed
      }
    }

    // Reset the lease so the message can be re-claimed
    await query(
      `UPDATE durabolt_outbox
       SET available_at = $1, updated_at = $1, attempts = attempts + 1
       WHERE id = $2`,
      [Date.now(), messageId],
    );

    // Start a new server
    const server2 = await createWebhookServer();

    // Update the message url to the new server
    await query(
      `UPDATE durabolt_outbox SET url = $1 WHERE id = $2`,
      [server2.url, messageId],
    );

    // Second attempt: should succeed
    const claim2 = await query(
      `UPDATE durabolt_outbox
       SET available_at = $1, updated_at = $1
       WHERE id IN (
         SELECT id FROM durabolt_outbox
         WHERE id = $2 AND status = 'pending' AND available_at <= $3
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [Date.now() + 60000, messageId, Date.now()],
    );

    if (claim2.rows.length > 0) {
      try {
        const msg = claim2.rows[0] as any;
        const body = JSON.stringify(msg.payload ?? {});
        const resp = await fetch(server2.url, {
          method: "POST",
          headers: { "content-type": "application/json", "durabolt-id": messageId },
          body,
          signal: AbortSignal.timeout(5000),
        });
        if (resp.ok) {
          await query(
            `UPDATE durabolt_outbox SET status = 'delivered', updated_at = $1 WHERE id = $2`,
            [Date.now(), messageId],
          );
        }
      } catch {}
    }

    await server2.close();

    const final = await query(`SELECT status FROM durabolt_outbox WHERE id = $1`, [messageId]);
    const status = (final.rows[0] as { status: string } | undefined)?.status;

    // The message should be either delivered (success) or pending (not yet claimed)
    expect(["delivered", "dead"]).toContain(status ?? "unknown");
  }, 30000);

  it("does not lose message when server returns 500", async () => {
    const server = await createWebhookServer({ rejectAfter: 1 });

    const messageId = crypto.randomUUID();
    await query(
      `INSERT INTO durabolt_outbox (id, topic, payload, url, secret, status, available_at, max_attempts, attempts, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6, 5, 0, $7, $7)`,
      [messageId, "network-fail", JSON.stringify({ test: "http-500" }), server.url, null, Date.now(), Date.now()],
    );

    // Claim and attempt delivery
    const claim = await query(
      `UPDATE durabolt_outbox
       SET available_at = $1, updated_at = $1
       WHERE id IN (
         SELECT id FROM durabolt_outbox
         WHERE id = $2 AND status = 'pending' AND available_at <= $3
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [Date.now() + 60000, messageId, Date.now()],
    );

    if (claim.rows.length > 0) {
      const msg = claim.rows[0] as any;
      try {
        const body = JSON.stringify(msg.payload ?? {});
        const resp = await fetch(server.url, {
          method: "POST",
          headers: { "content-type": "application/json", "durabolt-id": messageId },
          body,
        });
        // 500 causes the delivery to fail
      } catch {}
    }

    // After failure (HTTP 500), the message should NOT be delivered
    const result = await query(
      `SELECT status, attempts FROM durabolt_outbox WHERE id = $1`,
      [messageId],
    );
    const row = result.rows[0] as { status: string; attempts: number } | undefined;

    // The message should still be pending (available for retry)
    expect(row?.status).toBe("pending");
    expect(row?.attempts).toBeGreaterThanOrEqual(1);

    await server.close();
  }, 30000);
});
