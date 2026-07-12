/**
 * Runnable end-to-end demo of durabolt:
 *   - an idempotent POST /charge endpoint (safe to retry, never double-charges)
 *   - a transactional outbox that emits "payment.succeeded"
 *   - an outbox handler that would notify downstream systems
 *   - a signed webhook delivered to a receiver endpoint in the same process
 *
 * Uses the in-memory store so it runs with zero external services:
 *   npm run build && npm run example:express      (or: npx tsx examples/express-payments.ts)
 */
import express from "express";
import { MemoryStore, once, Outbox, sendWebhook, verify } from "../src/index.js";
import { idempotency } from "../src/adapters/express.js";

const store = new MemoryStore();
const WEBHOOK_SECRET = "whsec_demo_secret";

async function main() {
  await store.migrate();

  // A worker that delivers outbox messages (handlers + HTTP webhooks) reliably.
  const outbox = new Outbox(store, {
    pollIntervalMs: 250,
    onDeadLetter: (m, e) => console.error("[dead-letter]", m.topic, e),
  });
  outbox.on("payment.succeeded", async (payload) => {
    console.log("[handler] payment.succeeded ->", payload);
  });
  outbox.start();

  const PORT = 3999;
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString("utf8");
      },
    }),
  );

  // Fake payment gateway that would be unsafe to call twice.
  let gatewayCalls = 0;
  async function chargeCard(amount: number) {
    gatewayCalls++;
    return { id: `ch_${Date.now()}`, amount, status: "succeeded" as const };
  }

  // Idempotent endpoint: retrying with the same Idempotency-Key is safe.
  app.post("/charge", idempotency(store), async (req, res) => {
    const amount = Number(req.body?.amount ?? 0);
    const key = req.header("Idempotency-Key") ?? `charge:${amount}:${Date.now()}`;

    // Belt-and-braces: also guard the gateway call with once().
    const charge = await once(store, `gw:${key}`, () => chargeCard(amount));

    // Atomically record the outcome AND enqueue the event (no dual-write bug).
    await store.transaction(async (tx) => {
      await outbox.emitWithin(tx, "payment.succeeded", { chargeId: charge.id, amount });
    });

    // Durably deliver a signed webhook to a downstream consumer.
    await sendWebhook(store, {
      url: `http://127.0.0.1:${PORT}/receiver`,
      event: "payment.succeeded",
      payload: { chargeId: charge.id, amount },
      secret: WEBHOOK_SECRET,
    });

    res.status(201).json({ charge, gatewayCalls });
  });

  // A downstream webhook receiver that verifies the signature.
  app.post("/receiver", (req, res) => {
    const sig = req.header("Durabolt-Signature") ?? "";
    const rawBody = (req as express.Request & { rawBody?: string }).rawBody ?? "";
    try {
      verify({ secret: WEBHOOK_SECRET, body: rawBody, header: sig });
      console.log("[receiver] verified webhook:", req.body);
      res.status(200).json({ ok: true });
    } catch {
      console.error("[receiver] REJECTED bad signature");
      res.status(400).json({ ok: false });
    }
  });

  const server = app.listen(PORT, async () => {
    console.log(`Demo listening on http://127.0.0.1:${PORT}`);

    // Fire the same request twice with the same Idempotency-Key.
    const headers = { "content-type": "application/json", "Idempotency-Key": "demo-key-123" };
    const body = JSON.stringify({ amount: 4200 });

    const first = await fetch(`http://127.0.0.1:${PORT}/charge`, { method: "POST", headers, body });
    const second = await fetch(`http://127.0.0.1:${PORT}/charge`, { method: "POST", headers, body });

    console.log("first  ->", first.status, await first.json());
    console.log("second ->", second.status, await second.json(), "(replayed, gateway NOT called again)");
    console.log(`gateway was called ${gatewayCalls} time(s) total (expected: 1)`);

    // Give the outbox worker a moment to deliver, then shut down.
    setTimeout(async () => {
      console.log("outbox counts:", await store.outboxCounts());
      await outbox.stop();
      server.close();
      await store.close();
      process.exit(0);
    }, 1500);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
