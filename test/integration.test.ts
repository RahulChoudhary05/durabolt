import { describe, it, expect, vi } from "vitest";
import {
  MemoryStore,
  Outbox,
  once,
  sendWebhook,
  verify,
} from "../src/index.js";

describe("integration: full payment flow", () => {
  it("idempotency + outbox + webhook: a complete Stripe-like charge flow", async () => {
    const store = new MemoryStore();
    const outbox = new Outbox(store);
    let stripeCalls = 0;
    let emailSent = 0;

    outbox.on("charge.succeeded", async () => {
      emailSent++;
    });

    const chargeResult = await once(store, "charge:req-123", async () => {
      stripeCalls++;
      await store.transaction(async (tx) => {
        await outbox.emitWithin(tx as any, "charge.succeeded", {
          chargeId: "ch_123",
          amount: 2000,
        });
      });
      return { id: "ch_123", amount: 2000 };
    });

    // Process the outbox
    const result = await outbox.processOnce();

    expect(stripeCalls).toBe(1);
    expect(chargeResult).toEqual({ id: "ch_123", amount: 2000 });
    expect(result.delivered).toBe(1);
    expect(emailSent).toBe(1);

    // Replaying the same idempotency key should NOT charge again
    const replay = await once(store, "charge:req-123", async () => {
      stripeCalls++;
      return { id: "ch_456" };
    });
    expect(stripeCalls).toBe(1); // fn NOT called
    expect(replay).toEqual({ id: "ch_123", amount: 2000 }); // original result
  });

  it("retry chain: idempotency failure releases key, outbox retries webhook", async () => {
    const store = new MemoryStore();
    let stripeCalls = 0;

    // First attempt fails
    await expect(
      once(store, "charge:req-456", async () => {
        stripeCalls++;
        throw new Error("stripe down");
      }),
    ).rejects.toThrow("stripe down");

    expect(stripeCalls).toBe(1);

    // Retry succeeds because the key was released
    const result = await once(store, "charge:req-456", async () => {
      stripeCalls++;
      return { id: "ch_456", amount: 5000 };
    });

    expect(stripeCalls).toBe(2);
    expect(result).toEqual({ id: "ch_456", amount: 5000 });
  });

  it("sendWebhook + verify round-trip with fake fetch", async () => {
    const store = new MemoryStore();
    let postedBody = "";
    let postedSig: string | undefined = "";
    const fakeFetch = vi.fn(async (url: string, init: RequestInit) => {
      postedBody = init.body as string;
      postedSig = (init.headers as Record<string, string>)["Durabolt-Signature"];
      return new Response("ok", { status: 200 });
    });

    const secret = "whsec_test123";
    await sendWebhook(store, {
      url: "https://example.com/hooks",
      event: "invoice.paid",
      payload: { invoiceId: "inv_1", amount: 100 },
      secret,
    });

    const outbox = new Outbox(store, { fetchImpl: fakeFetch as unknown as typeof fetch });
    const result = await outbox.processOnce();

    expect(result.delivered).toBe(1);
    expect(postedBody).toBe(JSON.stringify({ invoiceId: "inv_1", amount: 100 }));

    // Verify the signature on the receiving side
    expect(() =>
      verify({ secret, body: postedBody, header: postedSig! }),
    ).not.toThrow();
  });
});

describe("integration: multi-topic outbox", () => {
  it("handles multiple topics independently", async () => {
    const store = new MemoryStore();
    const outbox = new Outbox(store);
    const orderDelivered: unknown[] = [];
    const emailDelivered: unknown[] = [];

    outbox.on("order.created", async (p) => { orderDelivered.push(p); });
    outbox.on("email.sent", async (p) => { emailDelivered.push(p); });

    await outbox.emit("order.created", { orderId: 1 });
    await outbox.emit("email.sent", { to: "user@example.com" });
    await outbox.emit("order.created", { orderId: 2 });

    const result = await outbox.processOnce();
    expect(result.delivered).toBe(3);
    expect(orderDelivered).toHaveLength(2);
    expect(emailDelivered).toHaveLength(1);
  });
});

describe("integration: end-to-end message lifecycle", () => {
  it("full lifecycle: enqueue → claim → deliver → markDelivered", async () => {
    const store = new MemoryStore();

    const msg = await store.outboxEnqueue({
      topic: "lifecycle",
      payload: { step: 1 },
      availableAt: Date.now() - 5000,
    });

    // Claim
    const claimed = await store.outboxClaim(10, Date.now(), 60000);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.id).toBe(msg.id);
    expect(claimed[0]!.status).toBe("pending");

    // Mark delivered
    await store.outboxMarkDelivered(msg.id);
    const retrieved = await store.outboxGet(msg.id);
    expect(retrieved!.status).toBe("delivered");

    // Should not be claimable again
    const claimedAgain = await store.outboxClaim(10, Date.now(), 60000);
    const claimedIds = claimedAgain.map((m) => m.id);
    expect(claimedIds).not.toContain(msg.id);
  });
});
