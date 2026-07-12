import { describe, it, expect } from "vitest";
import { MemoryStore, once, IdempotencyConflictError } from "../src/index.js";

describe("once()", () => {
  it("executes fn exactly once and replays the stored result", async () => {
    const store = new MemoryStore();
    let calls = 0;
    const run = () => once(store, "k1", async () => ({ n: ++calls }));

    const a = await run();
    const b = await run();

    expect(a).toEqual({ n: 1 });
    expect(b).toEqual({ n: 1 });
    expect(calls).toBe(1);
  });

  it("releases the key when fn throws, allowing a retry", async () => {
    const store = new MemoryStore();
    let calls = 0;

    await expect(
      once(store, "k2", async () => {
        calls++;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const result = await once(store, "k2", async () => {
      calls++;
      return "ok";
    });

    expect(result).toBe("ok");
    expect(calls).toBe(2);
  });

  it("shares the result across concurrent duplicates (single execution)", async () => {
    const store = new MemoryStore();
    let calls = 0;
    const slow = () =>
      once(
        store,
        "k3",
        async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 40));
          return calls;
        },
        { pollIntervalMs: 5 },
      );

    const [a, b] = await Promise.all([slow(), slow()]);

    expect(calls).toBe(1);
    expect(a).toBe(1);
    expect(b).toBe(1);
  });

  it("re-executes after the ttl expires", async () => {
    let t = 1000;
    const store = new MemoryStore({ clock: () => t });
    let calls = 0;
    const run = () => once(store, "k4", async () => ++calls, { ttlMs: 100 });

    await run();
    t = 1050; // still within ttl
    await run();
    expect(calls).toBe(1);

    t = 2000; // expired
    await run();
    expect(calls).toBe(2);
  });

  it("throws IdempotencyConflictError if a duplicate never resolves in time", async () => {
    const store = new MemoryStore();
    // Manually reserve the key and leave it pending.
    await store.idempotencyBegin("k5", 60_000);

    await expect(
      once(store, "k5", async () => "unused", { waitForPendingMs: 30, pollIntervalMs: 5 }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
  });
});
