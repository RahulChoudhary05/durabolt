/**
 * Worker child process for chaos tests.
 *
 * Environment variables:
 *   CHAOS_WORKER_LABEL  - name for logging
 *   CHAOS_CLAIM_ID      - if set, worker will only claim+deliver this specific message
 *   CHAOS_SLOW_MS       - artificial delay before marking delivered (to simulate in-flight work)
 *
 * The worker:
 *   1. Connects to Postgres via DATABASE_URL
 *   2. Claims due messages from durabolt_outbox
 *   3. Delivers them (handler or webhook)
 *   4. Sends "delivered:<id>" IPC message on success
 *   5. Sends "failed:<id>:<err>" IPC message on failure
 */

import pg from "pg";

async function main() {
  const label = process.env.CHAOS_WORKER_LABEL ?? "unknown";
  const claimId = process.env.CHAOS_CLAIM_ID ?? null;
  const slowMs = Number(process.env.CHAOS_SLOW_MS ?? "0");
  const url = process.env.DATABASE_URL;
  if (!url) {
    process.send?.({ type: "error", message: "DATABASE_URL not set" });
    process.exit(1);
  }

  const pool = new pg.Pool({ connectionString: url });

  try {
    const now = Date.now();

    // Claim a single message (the one specified, or any due)
    let message: { id: string; topic: string; payload: unknown; url: string | null; secret: string | null } | null = null;

    if (claimId) {
      // Claim a specific message by id
      const claim = await pool.query(
        `UPDATE durabolt_outbox
         SET available_at = $1, updated_at = $1
         WHERE id IN (
           SELECT id FROM durabolt_outbox
           WHERE id = $2 AND status = 'pending' AND available_at <= $3
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`,
        [now + 60000, claimId, now],
      );
      message = claim.rows[0] as any ?? null;
    } else {
      // Claim the first due message
      const claim = await pool.query(
        `UPDATE durabolt_outbox
         SET available_at = $1, updated_at = $1
         WHERE id IN (
           SELECT id FROM durabolt_outbox
           WHERE status = 'pending' AND available_at <= $2
           ORDER BY available_at
           FOR UPDATE SKIP LOCKED
           LIMIT 1
         )
         RETURNING *`,
        [now + 60000, now],
      );
      message = claim.rows[0] as any ?? null;
    }

    if (!message) {
      process.send?.({ type: "info", label, message: "no message to claim" });
      await pool.end();
      process.exit(0);
    }

    process.send?.({ type: "claimed", label, messageId: message.id });

    // Simulate slow delivery if configured
    if (slowMs > 0) {
      await new Promise((r) => setTimeout(r, slowMs));
    }

    // Deliver: for webhook messages, POST; for topic messages, just resolve
    if (message.url) {
      const body = JSON.stringify(message.payload ?? {});
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);

      try {
        const resp = await fetch(message.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "durabolt-id": message.id,
          },
          body,
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        process.send?.({ type: "delivered", label, messageId: message.id });
      } catch (err: any) {
        clearTimeout(timer);
        throw err;
      }
    }

    // Mark delivered
    await pool.query(
      `UPDATE durabolt_outbox SET status = 'delivered', updated_at = $2 WHERE id = $1`,
      [message.id, Date.now()],
    );
    process.send?.({ type: "delivered", label, messageId: message.id });
  } catch (err: any) {
    process.send?.({ type: "failed", label, error: err.message });
  } finally {
    await pool.end();
    process.exit(0);
  }
}

main().catch((err) => {
  process.send?.({ type: "error", message: err.message });
  process.exit(1);
});
