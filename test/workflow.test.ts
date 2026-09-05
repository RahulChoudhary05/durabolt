import { describe, it, expect } from "vitest";
import { MemoryStore, runWorkflow, WorkflowError } from "../src/index.js";

describe("runWorkflow()", () => {
  it("runs steps in order and returns the body's value", async () => {
    const store = new MemoryStore();
    const order: string[] = [];

    const result = await runWorkflow(store, "run-1", async (wf) => {
      const a = await wf.step("a", async () => {
        order.push("a");
        return 1;
      });
      const b = await wf.step("b", async () => {
        order.push("b");
        return a + 1;
      });
      return b * 10;
    });

    expect(order).toEqual(["a", "b"]);
    expect(result).toBe(20);
  });

  it("runs each step exactly once across re-runs (replays stored results)", async () => {
    const store = new MemoryStore();
    const calls = { a: 0, b: 0 };

    const body = (wf: import("../src/index.js").Workflow) =>
      (async () => {
        const a = await wf.step("a", async () => {
          calls.a++;
          return "A";
        });
        const b = await wf.step("b", async () => {
          calls.b++;
          return a + "B";
        });
        return b;
      })();

    const first = await runWorkflow(store, "run-2", body);
    const second = await runWorkflow(store, "run-2", body);

    expect(first).toBe("AB");
    expect(second).toBe("AB");
    expect(calls).toEqual({ a: 1, b: 1 });
  });

  it("resumes from the failed step after a mid-workflow crash (default onError: resume)", async () => {
    const store = new MemoryStore();
    const calls = { charge: 0, ship: 0 };
    let failShip = true;

    const attempt = () =>
      runWorkflow(store, "order-42", async (wf) => {
        const charge = await wf.step("charge", async () => {
          calls.charge++;
          return { id: "ch_1" };
        });
        const ship = await wf.step("ship", async () => {
          calls.ship++;
          if (failShip) throw new Error("carrier down");
          return { tracking: "T1", chargeId: charge.id };
        });
        return ship;
      });

    // First attempt: "charge" succeeds, "ship" throws — error propagates.
    await expect(attempt()).rejects.toThrow("carrier down");

    // Recover and retry: "charge" must NOT run again, "ship" runs and succeeds.
    failShip = false;
    const result = await attempt();

    expect(result).toEqual({ tracking: "T1", chargeId: "ch_1" });
    expect(calls.charge).toBe(1); // exactly once despite the retry
    expect(calls.ship).toBe(2); // failed once, then succeeded
  });

  it("compensates completed steps in reverse order on failure (saga)", async () => {
    const store = new MemoryStore();
    const events: string[] = [];

    await expect(
      runWorkflow(
        store,
        "booking-1",
        async (wf) => {
          await wf.step("hold-seat", async () => {
            events.push("hold-seat");
            return { id: "seat_9" };
          }, { compensate: (s) => void events.push(`release-seat:${s.id}`) });

          await wf.step("charge", async () => {
            events.push("charge");
            return { id: "ch_9" };
          }, { compensate: (c) => void events.push(`refund:${c.id}`) });

          await wf.step("ticket", async () => {
            events.push("ticket");
            throw new Error("ticketing failed");
          });
        },
        { onError: "compensate" },
      ),
    ).rejects.toThrow("ticketing failed");

    expect(events).toEqual([
      "hold-seat",
      "charge",
      "ticket",
      "refund:ch_9", // reverse order: charge's compensation first…
      "release-seat:seat_9", // …then hold-seat's
    ]);
  });

  it("runs each compensation exactly once, even if invoked again", async () => {
    const store = new MemoryStore();
    let refunds = 0;

    const run = () =>
      runWorkflow(
        store,
        "saga-once",
        async (wf) => {
          await wf.step("charge", async () => ({ id: "ch" }), {
            compensate: () => {
              refunds++;
            },
          });
          await wf.step("fail", async () => {
            throw new Error("nope");
          });
        },
        { onError: "compensate" },
      );

    await expect(run()).rejects.toThrow("nope");
    // A second identical run re-enters compensation but the compensate key is
    // already recorded, so the refund side-effect does not fire twice.
    await expect(run()).rejects.toThrow("nope");

    expect(refunds).toBe(1);
  });

  it("wraps a failed compensation in WorkflowError carrying cause + details", async () => {
    const store = new MemoryStore();

    let caught: unknown;
    try {
      await runWorkflow(
        store,
        "saga-badcomp",
        async (wf) => {
          await wf.step("a", async () => 1, {
            compensate: () => {
              throw new Error("rollback failed");
            },
          });
          await wf.step("b", async () => {
            throw new Error("original failure");
          });
        },
        { onError: "compensate" },
      );
    } catch (e) {
      caught = e;
    }
    const error = caught as WorkflowError;

    expect(error).toBeInstanceOf(WorkflowError);
    const cause = (error as { cause?: unknown }).cause as Error;
    expect(cause.message).toBe("original failure");
    expect(error.compensationErrors).toHaveLength(1);
    expect(error.compensationErrors?.[0]?.step).toBe("a");
  });

  it("rejects duplicate step names within a run", async () => {
    const store = new MemoryStore();

    await expect(
      runWorkflow(store, "dup", async (wf) => {
        await wf.step("same", async () => 1);
        await wf.step("same", async () => 2);
      }),
    ).rejects.toBeInstanceOf(WorkflowError);
  });

  it("does not compensate under the default resume strategy", async () => {
    const store = new MemoryStore();
    let compensated = false;

    await expect(
      runWorkflow(store, "no-comp", async (wf) => {
        await wf.step("a", async () => 1, {
          compensate: () => {
            compensated = true;
          },
        });
        await wf.step("b", async () => {
          throw new Error("boom");
        });
      }),
    ).rejects.toThrow("boom");

    expect(compensated).toBe(false);
  });

  it("keeps step results forever by default (no ttl expiry mid-run)", async () => {
    let t = 0;
    const store = new MemoryStore({ clock: () => t });
    let calls = 0;

    const body = (wf: import("../src/index.js").Workflow) =>
      wf.step("a", async () => ++calls);

    await runWorkflow(store, "ttl-run", body);
    t = 100 * 24 * 60 * 60 * 1000; // 100 days later
    await runWorkflow(store, "ttl-run", body);

    expect(calls).toBe(1); // still replayed, not re-executed
  });
});
