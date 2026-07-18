/**
 * Worker child process for chaos tests.
 *
 * This drives durabolt's REAL Outbox/PostgresStore against a real database, so
 * the chaos suite exercises the library itself (claiming via FOR UPDATE SKIP
 * LOCKED, signed webhook delivery, backoff/retry, dead-lettering) — not a
 * hand-rolled reimplementation.
 *
 * Environment variables:
 *   CHAOS_WORKER_LABEL   - name for logging
 *   CHAOS_CLAIM_ID       - if set, run until THIS message is delivered/dead, then exit
 *   CHAOS_LEASE_MS       - claim lease, in ms (default 800 — short so recovery is fast)
 *   CHAOS_HTTP_TIMEOUT_MS- per-attempt webhook timeout (default 5000)
 *   CHAOS_MAX_RUN_MS     - safety cap on total run time (default 20000)
 *
 * The worker loops `processOnce()` until its exit condition, then closes cleanly.
 * A SIGKILL mid-delivery simply drops the process; the committed lease expires
 * and another worker re-claims the message.
 */

import { Outbox } from "../src/outbox.js";
import { PostgresStore } from "../src/stores/postgres.js";

async function main() {
  const label = process.env.CHAOS_WORKER_LABEL ?? "unknown";
  const claimId = process.env.CHAOS_CLAIM_ID ?? null;
  const leaseMs = Number(process.env.CHAOS_LEASE_MS ?? "800");
  const httpTimeoutMs = Number(process.env.CHAOS_HTTP_TIMEOUT_MS ?? "5000");
  const maxRunMs = Number(process.env.CHAOS_MAX_RUN_MS ?? "20000");

  const url = process.env.DATABASE_URL;
  if (!url) {
    process.send?.({ type: "error", message: "DATABASE_URL not set" });
    process.exit(1);
  }

  const store = new PostgresStore({ connectionString: url });
  const outbox = new Outbox(store, {
    leaseMs,
    batchSize: 5,
    httpTimeoutMs,
    backoff: { baseMs: 100, maxMs: 1000, jitter: 0 },
    onError: () => undefined,
    onDeadLetter: () => undefined,
  });

  const deadline = Date.now() + maxRunMs;
  try {
    for (;;) {
      if (Date.now() > deadline) break;

      const result = await outbox.processOnce();
      if (result.delivered > 0) {
        process.send?.({ type: "delivered", label, count: result.delivered });
      }

      if (claimId) {
        const msg = await store.outboxGet(claimId);
        if (!msg || msg.status === "delivered" || msg.status === "dead") break;
      } else {
        const counts = await store.outboxCounts();
        if (counts.pending === 0) break;
      }

      await new Promise((r) => setTimeout(r, 100));
    }
  } catch (err: unknown) {
    process.send?.({ type: "error", message: (err as Error)?.message ?? String(err) });
  } finally {
    await store.close().catch(() => undefined);
    process.exit(0);
  }
}

main().catch((err) => {
  process.send?.({ type: "error", message: err?.message ?? String(err) });
  process.exit(1);
});
