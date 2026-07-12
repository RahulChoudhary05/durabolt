/**
 * Production-style example: Stripe payment with full durability.
 *
 * Demonstrates:
 *   - Idempotent charge (safe retries)
 *   - Transactional outbox (order + event atomically)
 *   - Signed webhook to downstream service
 *   - Graceful shutdown
 *   - Error monitoring
 *
 * Usage:
 *   npx tsx examples/stripe-production-flow.ts
 */

import express from "express";
import { MemoryStore, once, Outbox, sendWebhook, generateSecret, verify } from "../src/index.js";
import { idempotency } from "../src/adapters/express.js";

async function main() {
  const WEBHOOK_SECRET = generateSecret();
  const store = new MemoryStore();
  await store.migrate();

  // ── Outbox worker with monitoring ──
  const outbox = new Outbox(store, {
    pollIntervalMs: 200,
    batchSize: 20,
    onDeadLetter: (msg, err) => {
      console.error(`[MONITOR] Dead-letter: ${msg.topic} id=${msg.id} error=${err}`);
      // In production: send to Slack / PagerDuty / Datadog
    },
    onError: (err) => {
      console.error(`[MONITOR] Worker error:`, err);
    },
  });

  outbox.on("payment.succeeded", async (payload) => {
    console.log(`[HANDLER] Send confirmation email for charge ${(payload as any).chargeId}`);
  });

  outbox.on("payment.failed", async (payload) => {
    console.log(`[HANDLER] Notify user about failed payment:`, payload);
  });

  outbox.start();

  // ── Fake payment gateway ──
  let totalCharges = 0;
  async function stripeCharge(amount: number, shouldFail = false) {
    if (shouldFail) throw new Error("Insufficient funds");
    totalCharges++;
    return { id: `ch_${Date.now()}`, amount, status: "succeeded" as const };
  }

  // ── Express app ──
  const app = express();
  app.use(express.json({
    verify: (req, _res, buf) => {
      (req as any).rawBody = buf.toString("utf8");
    },
  }));

  // Health check
  app.get("/health", async (_req, res) => {
    const counts = await store.outboxCounts();
    res.json({
      status: counts.dead > 0 ? "degraded" : "healthy",
      uptime: process.uptime(),
      outbox: counts,
      totalCharges,
      memory: process.memoryUsage().rss,
    });
  });

  // Idempotent charge endpoint
  app.post("/charges", idempotency(store), async (req, res) => {
    const { amount, idempotencyKey, shouldFail } = req.body as {
      amount: number;
      idempotencyKey: string;
      shouldFail?: boolean;
    };

    // Guard: even without the header, once() prevents duplicates
    const charge = await once(store, `stripe:${idempotencyKey}`, () =>
      stripeCharge(amount, shouldFail),
    );

    // Atomic: save order + emit event together
    await store.transaction(async (tx) => {
      // In production: await tx.query("INSERT INTO orders ...");
      await outbox.emitWithin(tx, "payment.succeeded", {
        chargeId: charge.id,
        amount,
        timestamp: new Date().toISOString(),
      });
    });

    // Reliable webhook to downstream
    await sendWebhook(store, {
      url: `http://127.0.0.1:${PORT}/webhooks/payment`,
      event: "payment.succeeded",
      payload: { chargeId: charge.id, amount },
      secret: WEBHOOK_SECRET,
    });

    res.status(201).json({ charge, totalCharges });
  });

  // Inbound webhook receiver (signed)
  app.post("/webhooks/payment", (req, res) => {
    const sig = req.header("Durabolt-Signature") ?? "";
    const rawBody = (req as any).rawBody ?? "";

    try {
      verify({ secret: WEBHOOK_SECRET, body: rawBody, header: sig });
      console.log(`[WEBHOOK] Verified: ${JSON.stringify(req.body)}`);
      res.status(200).json({ ok: true });
    } catch {
      console.error(`[WEBHOOK] INVALID SIGNATURE — possible tampering`);
      res.status(400).json({ ok: false, error: "invalid_signature" });
    }
  });

  const PORT = 4000;
  const server = app.listen(PORT, async () => {
    console.log(`\n🚀 Durabolt production demo running on :${PORT}\n`);

    // ── Success scenario ──
    console.log("─── Scenario 1: Successful payment ───");
    const body = JSON.stringify({ amount: 5000, idempotencyKey: "pay-001" });
    const headers = { "content-type": "application/json", "Idempotency-Key": "req-001" };

    const r1 = await fetch(`http://127.0.0.1:${PORT}/charges`, { method: "POST", headers, body });
    const r2 = await fetch(`http://127.0.0.1:${PORT}/charges`, { method: "POST", headers, body });

    const d1 = await r1.json() as any;
    const d2 = await r2.json() as any;
    console.log(`  First:  ${r1.status} charge=${d1.charge?.id}`);
    console.log(`  Second: ${r2.status} charge=${d2.charge?.id} (replayed, totalCharges=${d2.totalCharges})`);

    // ── Health check ──
    const health = await fetch(`http://127.0.0.1:${PORT}/health`);
    console.log(`\n─── Health ───`);
    console.log(`  ${JSON.stringify(await health.json(), null, 2)}`);

    // ── Shutdown ──
    await outbox.stop();
    server.close();
    await store.close();
    console.log(`\n✅ Demo complete`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
