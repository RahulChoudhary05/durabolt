/**
 * Idempotent endpoint and webhook receiver with the web-standard Request and
 * Response, as used by Next.js route handlers, Hono, Bun and others.
 *
 *   npx tsx examples/web-standard.ts
 */
import { generateSecret, MemoryStore, once, Outbox, sendWebhook } from "../src/index.js";
import { verifyWebhookRequest, withIdempotency } from "../src/adapters/web.js";

const store = new MemoryStore();
const secret = generateSecret("standard");
let charges = 0;

// In Next.js this would be `export const POST = ...` in app/api/charge/route.ts
const charge = withIdempotency(store, async (request: Request) => {
  const { amount } = (await request.json()) as { amount: number };
  return Response.json({ id: `ch_${++charges}`, amount }, { status: 201 });
});

async function receiveWebhook(request: Request): Promise<Response> {
  const { body, id } = await verifyWebhookRequest(request, { secret });
  await once(store, `webhook:${id}`, async () => console.log("webhook received:", body));
  return new Response();
}

const post = (amount: number) =>
  charge(
    new Request("https://shop.test/api/charge", {
      method: "POST",
      headers: { "idempotency-key": "order-42" },
      body: JSON.stringify({ amount }),
    }),
  );

for (const [label, amount] of [["first", 100], ["retry", 100], ["different body", 999]] as const) {
  const response = await post(amount);
  console.log(`${label}: ${response.status}`, await response.text());
}
console.log(`charged ${charges} time(s) (expected: 1)`);

// Deliver a signed webhook straight into the receiver above.
const outbox = new Outbox(store, {
  fetchImpl: (url, init) => receiveWebhook(new Request(url as string, init)),
});
await sendWebhook(store, { url: "https://shop.test/hooks", event: "charge.paid", payload: { ok: true }, secret });
console.log("delivery:", await outbox.processOnce());
