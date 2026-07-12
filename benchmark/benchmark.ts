/**
 * Durabolt benchmark — measures throughput for idempotency, outbox, and webhooks.
 *
 * Usage:
 *   npx tsx benchmark/benchmark.ts
 *
 * Results are printed to stdout in a markdown table.
 */

import { MemoryStore, Outbox, once, sendWebhook, generateSecret } from "../src/index.js";

const WARMUP = 100;
const ITERATIONS = 1000;
const CONCURRENCY = 10;

function formatMs(ms: number): string {
  return ms < 1 ? `${(ms * 1000).toFixed(0)}μs` : `${ms.toFixed(2)}ms`;
}

async function benchmark(store: MemoryStore) {
  await store.migrate();

  // ── Idempotency benchmark ──
  {
    // Warmup
    for (let i = 0; i < WARMUP; i++) {
      await once(store, `warmup:${i}`, async () => ({ i }));
    }

    const start = performance.now();
    for (let i = 0; i < ITERATIONS; i++) {
      await once(store, `idem:${i}`, async () => ({ i }));
    }
    const duration = performance.now() - start;
    const opsPerSec = Math.round(ITERATIONS / (duration / 1000));
    const avg = duration / ITERATIONS;
    console.log(`| Idempotency (new keys) | ${ITERATIONS} ops | ${formatMs(avg)} avg | ${opsPerSec.toLocaleString()} ops/s |`);

    // Replay (same keys)
    const start2 = performance.now();
    for (let i = 0; i < ITERATIONS; i++) {
      await once(store, `idem:${i}`, async () => ({ i }));
    }
    const duration2 = performance.now() - start2;
    const opsPerSec2 = Math.round(ITERATIONS / (duration2 / 1000));
    const avg2 = duration2 / ITERATIONS;
    console.log(`| Idempotency (replay)   | ${ITERATIONS} ops | ${formatMs(avg2)} avg | ${opsPerSec2.toLocaleString()} ops/s |`);
  }

  // ── Outbox enqueue benchmark ──
  {
    const outbox = new Outbox(store);
    for (let i = 0; i < WARMUP; i++) {
      await outbox.emit("topic", { i });
    }

    const start = performance.now();
    for (let i = 0; i < ITERATIONS; i++) {
      await outbox.emit("topic", { i });
    }
    const duration = performance.now() - start;
    const opsPerSec = Math.round(ITERATIONS / (duration / 1000));
    const avg = duration / ITERATIONS;
    console.log(`| Outbox enqueue         | ${ITERATIONS} ops | ${formatMs(avg)} avg | ${opsPerSec.toLocaleString()} ops/s |`);
  }

  // ── Webhook sign + verify benchmark ──
  {
    const secret = generateSecret();
    const body = JSON.stringify({ amount: 4200, currency: "usd" });

    for (let i = 0; i < WARMUP; i++) {
      const { buildSignatureHeader, verify } = await import("../src/index.js");
      const header = buildSignatureHeader(secret, body);
      verify({ secret, body, header });
    }

    const { buildSignatureHeader, verify } = await import("../src/index.js");
    const start = performance.now();
    for (let i = 0; i < ITERATIONS; i++) {
      const header = buildSignatureHeader(secret, body);
      verify({ secret, body, header });
    }
    const duration = performance.now() - start;
    const opsPerSec = Math.round(ITERATIONS / (duration / 1000));
    const avg = duration / ITERATIONS;
    console.log(`| Webhook sign + verify  | ${ITERATIONS} ops | ${formatMs(avg)} avg | ${opsPerSec.toLocaleString()} ops/s |`);
  }

  // ── Concurrent idempotency (10 concurrent requests, same key) ──
  {
    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        once(store, `concurrent:single`, async () => {
          await new Promise((r) => setTimeout(r, 10));
          return { called: true };
        }),
      ),
    );
    const uniqueResults = new Set(results.map((r) => JSON.stringify(r)));
    console.log(`| Concurrent coalescing  | ${CONCURRENCY} req / 1 key | ${uniqueResults.size === 1 ? "✅ Correct (fn called once)" : "❌ Wrong"} | ${uniqueResults.size === 1 ? "All shared same result" : "fn executed multiple times"} |`);
  }

  await store.close();
}

console.log(`\n# Durabolt Benchmark`);
console.log(`Node: ${process.version}`);
console.log(`Date: ${new Date().toISOString()}\n`);
console.log(`| Test | Ops | Avg time | Throughput |`);
console.log(`|------|-----|----------|------------|`);

const store = new MemoryStore();
benchmark(store).catch(console.error);
