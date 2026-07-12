import { describe, it, expect } from "vitest";
import { MemoryStore, Outbox, once } from "../src/index.js";

describe("stress", () => {
  it("handles 1000 unique idempotency keys", async () => {
    const store = new MemoryStore();
    const results = await Promise.all(
      Array.from({ length: 1000 }, (_, i) =>
        once(store, `stress:${i}`, async () => i),
      ),
    );
    expect(results).toHaveLength(1000);
    expect(new Set(results).size).toBe(1000);
  });

  it("handles 100 concurrent requests for the same key", async () => {
    const store = new MemoryStore();
    let calls = 0;
    const results = await Promise.all(
      Array.from({ length: 100 }, () =>
        once(store, "concurrent-stress", async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 5));
          return "result";
        }),
      ),
    );
    expect(calls).toBe(1);
    expect(results.every((r) => r === "result")).toBe(true);
  });

  it("handles 500 outbox messages in a single processOnce batch", async () => {
    const store = new MemoryStore();
    const outbox = new Outbox(store, { batchSize: 500 });
    const delivered: number[] = [];
    outbox.on("bulk", (payload) => { delivered.push((payload as { i: number }).i); });

    for (let i = 0; i < 500; i++) {
      await outbox.emit("bulk", { i });
    }

    const result = await outbox.processOnce();
    expect(result.claimed).toBe(500);
    expect(result.delivered).toBe(500);
    expect(delivered).toHaveLength(500);
  });
});
