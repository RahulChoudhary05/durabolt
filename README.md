# @rahulchoudhary05/durabolt

**Durable side-effects for Node.js — on the database you already have.**

`@rahulchoudhary05/durabolt` gives you three composable primitives that make risky backend
operations safe and self-healing, with **no extra server, no message broker, and
no SaaS**:

- **`once()` — exactly-once idempotency.** Never double-charge a card, double-send
  an email, or double-call a third-party API when a client retries.
- **`Outbox` — a transactional outbox.** Enqueue events in the *same* database
  transaction as your writes, so the classic "dual-write" bug disappears.
  Delivery is at-least-once and crash-safe.
- **Webhooks — signed, retried, verifiable delivery.** Send and receive webhooks
  with HMAC signatures, automatic retries with backoff, and a dead-letter state.

The core has **zero runtime dependencies** and ships with an in-memory store for
tests and local dev. For production, add the Postgres store (uses `FOR UPDATE
SKIP LOCKED` for safe multi-worker draining) — it's the only piece of
infrastructure you need.

```bash
npm install @rahulchoudhary05/durabolt
# production store (peer dependency):
npm install pg
```

> Requires Node.js 18+ (uses the global `fetch` and Web Crypto-grade primitives).

---

## Why durabolt?

Every backend that touches money, messaging, or third-party APIs eventually hits
the same three bugs:

1. **Duplicate side-effects on retry** — the client times out and retries, and
   now the customer is charged twice.
2. **The dual-write problem** — you commit a row *and* publish an event, but the
   process dies between the two; your data and your event stream drift apart.
3. **Unreliable webhooks** — a downstream endpoint is briefly down and the event
   is lost forever, with no retry and no way to replay.

Existing tools either make you run heavy infrastructure (a workflow cluster, a
broker) or hand your data to a paid SaaS. `@rahulchoudhary05/durabolt` solves all three as small,
incrementally-adoptable primitives that live in your own database. Start with a
single five-line `once()` and grow from there.

---

## Quick start

### 1. Exactly-once idempotency

```ts
import { once, MemoryStore } from "@rahulchoudhary05/durabolt";
// In production: import { PostgresStore } from "@rahulchoudhary05/durabolt/postgres";

const store = new MemoryStore();
await store.migrate();

// `fn` runs at most once per key. Retries return the stored result.
const charge = await once(store, `charge:${requestId}`, () =>
  stripe.charges.create({ amount, currency, source }),
);
```

If `fn` throws, the key is released so the operation can be safely retried.
Concurrent duplicates wait for the in-flight call and share its result.

### 2. Transactional outbox (no more dual-writes)

```ts
import { Outbox } from "@rahulchoudhary05/durabolt";

const outbox = new Outbox(store);
outbox.on("order.created", async (payload) => {
  await sendConfirmationEmail(payload);
});
outbox.start(); // background worker; or call outbox.processOnce() from cron/serverless

// Your write and the event commit or roll back together.
await store.transaction(async (tx) => {
  await tx.query("INSERT INTO orders (id, total) VALUES ($1, $2)", [id, total]);
  await outbox.emitWithin(tx, "order.created", { orderId: id, total });
});
```

### 3. Reliable, signed webhooks

```ts
import { sendWebhook } from "@rahulchoudhary05/durabolt";

// Durably enqueue; the Outbox worker signs, POSTs, and retries with backoff.
await sendWebhook(store, {
  url: "https://customer.example.com/hooks",
  event: "invoice.paid",
  payload: { invoiceId, amount },
  secret: endpointSigningSecret,
});
```

Verify inbound webhooks on the receiving side:

```ts
import { verify } from "@rahulchoudhary05/durabolt";

verify({ secret, body: rawRequestBody, header: req.headers["durabolt-signature"] });
// throws SignatureVerificationError on tamper / replay / bad secret
```

---

## Express integration

```ts
import express from "express";
import { MemoryStore } from "@rahulchoudhary05/durabolt";
import { idempotency, verifyWebhook } from "@rahulchoudhary05/durabolt/express";

const store = new MemoryStore();
await store.migrate();

const app = express();
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as any).rawBody = buf.toString("utf8");
    },
  }),
);

// Any route becomes idempotent via the `Idempotency-Key` header.
app.post("/charge", idempotency(store), async (req, res) => {
  const charge = await chargeCard(req.body.amount);
  res.status(201).json({ charge });
});

// Verify signatures on inbound webhooks.
app.post("/webhooks", verifyWebhook({ secret: process.env.WEBHOOK_SECRET! }), (req, res) => {
  // ...handle verified event...
  res.sendStatus(200);
});
```

A full runnable demo lives in [`examples/express-payments.ts`](./examples/express-payments.ts):

```bash
npm run build && npm run example:express
```

---

## Production: Postgres

```ts
import { PostgresStore } from "@rahulchoudhary05/durabolt/postgres";

const store = new PostgresStore({ connectionString: process.env.DATABASE_URL });
await store.migrate(); // creates durabolt_idempotency + durabolt_outbox

// Run one or more workers across your fleet — draining is concurrency-safe
// (FOR UPDATE SKIP LOCKED), so it scales horizontally.
const outbox = new Outbox(store);
outbox.start();
```

You can also pass an existing pool: `new PostgresStore({ pool })`.

---

## How it works

- **Idempotency** uses an atomic `INSERT ... ON CONFLICT` to reserve a key.
  The winner executes; everyone else reads the stored result.
- **The outbox** inserts messages in your transaction. A worker leases due
  messages with `FOR UPDATE SKIP LOCKED`, delivers them, and either marks them
  delivered, reschedules with exponential backoff, or dead-letters them after
  `maxAttempts`. A crashed worker's lease simply expires and another worker
  retries — that's the at-least-once guarantee.
- **Webhooks** are outbox messages with a `url` and `secret`. Delivery signs the
  body as `t=<unix>,v1=<hmac-sha256("<t>.<body>")>` and verification is
  constant-time with a timestamp tolerance to prevent replay.

Because delivery is **at-least-once**, design your handlers and webhook
receivers to be idempotent (the `Durabolt-Id` header and `once()` help here).

---

## Generating a WEBHOOK_SECRET

`WEBHOOK_SECRET` is a shared HMAC signing secret used to sign outgoing webhooks
and verify incoming ones. Both sender and receiver must know it.

#### Using `generateSecret()` (recommended)

The library exports a `generateSecret()` function that creates a cryptographically
secure 256-bit hex string:

```ts
import { generateSecret } from "@rahulchoudhary05/durabolt";

const secret = generateSecret();
console.log(secret); // => "a1b2c3d4..."
```

#### From the command line

**Node.js:**
```bash
node -e "import('@rahulchoudhary05/durabolt').then(m=>console.log(m.generateSecret()))"
```

Or without the package:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**OpenSSL:**
```bash
openssl rand -hex 32
```

Copy the output and set it as `WEBHOOK_SECRET` in your `.env` file or
environment. Store it securely — anyone with the secret can forge webhooks.

---

## API surface

| Import | Exports |
| --- | --- |
| `@rahulchoudhary05/durabolt` | `once`, `Outbox`, `generateSecret`, `sendWebhook`, `verify`, `sign`, `buildSignatureHeader`, `parseSignatureHeader`, `deliverWebhook`, `MemoryStore`, `backoff`, `sleep`, errors, types |
| `@rahulchoudhary05/durabolt/postgres` | `PostgresStore` |
| `@rahulchoudhary05/durabolt/express` | `idempotency`, `verifyWebhook` |

Bring your own database by implementing the `Store` interface (see
[`src/types.ts`](./src/types.ts)).

---

## License

MIT © contributors
