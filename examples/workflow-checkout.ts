/**
 * Durable workflow demo — resume-on-crash and saga rollback, using the
 * in-memory store so it runs with **no external services**.
 *
 *   npx tsx examples/workflow-checkout.ts
 *
 * It shows two things:
 *   1. A checkout that "crashes" after charging the card. Re-running the exact
 *      same workflow resumes at the next step — the card is charged only once.
 *   2. A booking saga where ticketing fails, so the seat hold and the payment
 *      are automatically rolled back in reverse order.
 */
import { MemoryStore, runWorkflow } from "../src/index.js";

const store = new MemoryStore();

// A tiny fake payment gateway that counts how many times it actually charged.
let charges = 0;
const gateway = {
  charge(amount: number) {
    charges++;
    return Promise.resolve({ id: `ch_${charges}`, amount });
  },
};

async function demoResumeOnCrash() {
  console.log("\n=== 1. Resume after a crash (exactly-once charge) ===");
  const runId = "checkout:req-123";
  let crashAfterCharge = true;

  const attempt = () =>
    runWorkflow(store, runId, async (wf) => {
      const order = await wf.step("create-order", async () => {
        console.log("  • create-order");
        return { id: "order_1", total: 4200 };
      });

      const charge = await wf.step("charge", async () => {
        console.log("  • charge");
        return gateway.charge(order.total);
      });

      // Simulate the process dying right after the charge is persisted.
      if (crashAfterCharge) {
        crashAfterCharge = false;
        throw new Error("💥 process crashed after charge");
      }

      await wf.step("send-receipt", async () => {
        console.log("  • send-receipt");
      });

      return { orderId: order.id, chargeId: charge.id };
    });

  try {
    await attempt();
  } catch (err) {
    console.log(`  crash: ${(err as Error).message}`);
  }

  const result = await attempt(); // resumes; does NOT re-run create-order/charge
  console.log("  result:", result);
  console.log(`  gateway charged ${charges} time(s) total (expected: 1)`);
}

async function demoSagaRollback() {
  console.log("\n=== 2. Saga rollback (reverse-order compensation) ===");
  const undone: string[] = [];

  try {
    await runWorkflow(
      store,
      "booking:req-456",
      async (wf) => {
        const seat = await wf.step("hold-seat", async () => ({ id: "seat_9" }), {
          compensate: (s) => void undone.push(`released ${s.id}`),
        });
        const charge = await wf.step("charge", async () => ({ id: "ch_saga" }), {
          compensate: (c) => void undone.push(`refunded ${c.id}`),
        });
        await wf.step("issue-ticket", async () => {
          void seat;
          void charge;
          throw new Error("ticketing system offline");
        });
      },
      { onError: "compensate" },
    );
  } catch (err) {
    console.log(`  failed: ${(err as Error).message}`);
  }

  console.log("  compensations ran in order:", undone);
  console.log("  (expected: refund first, then seat release)");
}

await demoResumeOnCrash();
await demoSagaRollback();
console.log("\nDone.");
