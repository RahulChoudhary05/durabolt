# durabolt

[![npm version](https://img.shields.io/npm/v/@rahulchoudhary05/durabolt.svg)](https://www.npmjs.com/package/@rahulchoudhary05/durabolt)
[![CI](https://github.com/RahulChoudhary05/durabolt/actions/workflows/ci.yml/badge.svg)](https://github.com/RahulChoudhary05/durabolt/actions/workflows/ci.yml)
[![npm provenance](https://img.shields.io/badge/npm-provenance-blue)](https://docs.npmjs.com/generating-provenance-statements)
[![runtime dependencies](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)](https://www.npmjs.com/package/@rahulchoudhary05/durabolt?activeTab=dependencies)
[![types](https://img.shields.io/badge/types-included-blue)](https://www.npmjs.com/package/@rahulchoudhary05/durabolt)
[![license](https://img.shields.io/npm/l/@rahulchoudhary05/durabolt.svg)](./LICENSE)

**Your database already runs 24/7. Let it run your side-effects too.**

durabolt stops double charges, lost events and dropped webhooks in Node.js, using the Postgres you already have. No broker, no extra server, no SaaS, zero dependencies. You don't adopt a platform; you `npm install` a function and call it where you need it.

| | What it does |
|---|---|
| 🔁 [`idempotency()` / `once()`](#1--idempotency-never-do-it-twice) | A retried request returns the first result instead of repeating the work |
| 📤 [`Outbox`](#2--transactional-outbox-never-lose-an-event) | Your data and its event commit, or roll back, together |
| 🔐 [Webhooks](#3--webhooks-that-arrive) | Signed, retried, replayable delivery, compatible with Standard Webhooks |
| 🧩 [`runWorkflow()`](#4--durable-workflows-and-sagas) | Multi-step operations that resume after a crash, or undo themselves |

```bash
npm install @rahulchoudhary05/durabolt pg
```

`pg` is only needed for the Postgres store. Node.js 18+. ESM, CommonJS and TypeScript.

**Contents:** [60-second start](#60-second-start) · [Three bugs it kills](#the-three-bugs-it-kills) · [Guides](#guides) · [Production](#running-in-production) · [How it works](#how-it-works) · [Performance](#performance) · [Security](#security) · [Comparison](#how-it-compares) · [FAQ](#faq) · [API](#api-reference)

---

## 60-second start

Make an endpoint safe to retry:

```ts
import express from "express";
import { PostgresStore } from "@rahulchoudhary05/durabolt/postgres";
import { idempotency } from "@rahulchoudhary05/durabolt/express";

const store = new PostgresStore({ connectionString: process.env.DATABASE_URL });
await store.migrate(); // creates two tables; safe on every boot

const app = express();
app.use(express.json());

app.post("/charge", idempotency(store), async (req, res) => {
  const charge = await chargeCard(req.body.amount);
  res.status(201).json(charge);
});
```

Now send the same request twice:

```bash
curl -i -X POST localhost:3000/charge -H "Idempotency-Key: order-42" \
     -H "Content-Type: application/json" -d '{"amount": 5000}'
```

The first request charges the card. The second gets the same response back, marked `Idempotent-Replayed: true`, and the card is not touched.

**No database at hand?** Use `new MemoryStore()` from `@rahulchoudhary05/durabolt` for tests and local development. It has the same behaviour, without the durability.

---

## The three bugs it kills

Any backend that touches money, messages or third-party APIs meets these sooner or later.

### 1. The retry that charges twice

```text
Client                     Server                    Payment gateway
  │── POST /charge ─────────▶│── charge $50 ───────────▶│
  │                          │◀───────────── success ───│
  │   ✗ response lost        │                          │
  │── POST /charge (retry) ─▶│── charge $50 ───────────▶│
  │◀──────────────── 200 ────│◀───────────── success ───│   🔴 charged TWICE
```

Nobody did anything wrong: the client retried, exactly as it should.
**Fix:** `idempotency()` or `once()` remembers the first result, and the retry reads it back.

### 2. The event that never happened

```text
App ── INSERT INTO orders ──▶ Database      ✓ saved
App ── 🔴 crash, deploy or OOM kill
App ── send confirmation ──▶ Email          ✗ never sent, and nothing knows it
```

Two systems, two operations, and a gap in between where your process can die.
**Fix:** `outbox.emitWithin(tx, …)` writes the event in the *same transaction* as the order. There is no gap. A worker delivers it afterwards.

### 3. The webhook that vanished

```text
You ── POST /webhook ──▶ Customer (restarting for 4 seconds)
    ✗ connection refused                    🔴 no retry, no record, no replay
```

You find out from a support ticket three days later.
**Fix:** `sendWebhook()` stores the delivery first. A worker signs it, sends it and retries with backoff. If it still fails it is kept as a dead letter, with the reason, ready to replay.

---

## Guides

### 1 · Idempotency: never do it twice

#### Express, Connect, `node:http`

```ts
import { idempotency } from "@rahulchoudhary05/durabolt/express";

app.post("/charge", idempotency(store), handler);
```

Mount it after your body parser, so that request bodies can be compared.

#### Next.js, Hono, Bun, SvelteKit, Remix

Anything built on the standard `Request` and `Response` uses `withIdempotency`:

```ts
// Next.js: app/api/charge/route.ts
import { withIdempotency } from "@rahulchoudhary05/durabolt/web";

export const POST = withIdempotency(store, async (request) => {
  const { amount } = await request.json();
  return Response.json(await chargeCard(amount), { status: 201 });
});
```

```ts
// Hono
app.post("/charge", (c) =>
  withIdempotency(store, async () => c.json(await chargeCard(), 201))(c.req.raw),
);
```

#### What clients see

Behaviour follows the IETF [`Idempotency-Key` draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/):

| Situation | Result |
|---|---|
| Same key again | Original status, exact body and content headers, plus `Idempotent-Replayed: true` |
| Same key while the first request is running | Waits for it, then replays (`409` if it takes longer than `waitForPendingMs`) |
| Same key with a **different body** | `422`, instead of a misleading replay |
| Client disconnects, then retries | The first request keeps the key; the work is not repeated |
| Handler throws or returns 5xx | Key is released, so a retry runs again |
| Server crashes mid-request | Key can be taken over after `staleAfterMs` |

> ⚠️ **Multi-user API? Set `scope`.** Keys are namespaced by method and URL. Add the authenticated user, so one client can never receive another client's stored response:
>
> ```ts
> idempotency(store, { scope: (req) => `${req.user.id}:${req.method}:${req.originalUrl}` });
> ```

<details>
<summary><b>All HTTP options</b></summary>

| Option | Default | Meaning |
|---|---|---|
| `scope` | method + URL | Namespace for keys |
| `fingerprint` | hash of the body | Function that picks what identifies a request, or `false` to disable the `422` check |
| `required` | `false` | Answer `400` when the header is missing |
| `header` | `Idempotency-Key` | Header to read |
| `ttlMs` | 24 hours | How long responses are replayed; `null` = forever |
| `waitForPendingMs` | 10 s | How long a concurrent duplicate waits |
| `staleAfterMs` | 30 s | Silence after which a crashed request's key can be taken over |
| `onError` | – | Called if a response could not be saved |

Responses are buffered in memory while being recorded, so do not wrap endless streams. `Set-Cookie` is never replayed.

</details>

#### Anywhere else: `once()`

Queue consumers, cron jobs, scripts:

```ts
import { once } from "@rahulchoudhary05/durabolt";

const charge = await once(store, `charge:${orderId}`, () =>
  stripe.charges.create({ amount, currency, source }, { idempotencyKey: `charge:${orderId}` }),
);
```

1. One caller **reserves** the key atomically. Only one can win.
2. The winner runs the function. Duplicates wait and share its result.
3. **Success:** the result is stored, and returned to every later call until the TTL expires.
4. **Failure:** the key is released and the error rethrown, so the next attempt can run.
5. **Crash:** the reservation stops being refreshed, and another caller can take over after `staleAfterMs`.

If the function succeeds but the result cannot be saved, the save is retried. If that fails too, you get a `ResultPersistenceError` carrying the result, and the key is *not* released.

> **What "once" can and cannot mean.** If a process dies in the instant between Stripe charging the card and durabolt recording it, no library can know the charge happened, and the operation runs again once the key goes stale. Passing the same key to the provider, as above, closes that last gap.

### 2 · Transactional outbox: never lose an event

```ts
import { Outbox } from "@rahulchoudhary05/durabolt";

const outbox = new Outbox(store);

outbox.on("order.created", async (payload, message) => {
  await sendConfirmationEmail(payload);
});
outbox.start(); // background worker

// The order and the event commit together, or not at all.
await store.transaction(async (tx) => {
  await tx.query("INSERT INTO orders (id, total) VALUES ($1, $2)", [id, total]);
  await outbox.emitWithin(tx, "order.created", { id, total });
});
```

`tx.query` runs SQL, so this needs `PostgresStore`.

**Already have a transaction open?** Pass your own `pg` client:

```ts
await client.query("BEGIN");
await client.query("UPDATE accounts SET active = true WHERE id = $1", [id]);
await outbox.emitWithin(client, "account.activated", { id });
await client.query("COMMIT");
```

`emitWithin` accepts any object with `query(text, params) => Promise<{ rows }>`, so an ORM's raw-query method can be adapted in a line or two.

**Options per message:** `outbox.emit("topic", payload, { id, maxAttempts, availableAt })`. A repeated `id` is stored once; `availableAt` (epoch ms) delays delivery.

**Delivery is at-least-once.** A message is never silently lost, but a handler can see one twice, for example if a worker dies just after finishing. Make handlers safe with one line:

```ts
outbox.on("order.created", (payload, message) =>
  once(store, `email:${message.id}`, () => sendConfirmationEmail(payload)),
);
```

#### Failures, dead letters and replay

A failing handler is retried with exponential backoff and jitter. The default 10 attempts span about 8 minutes; `maxAttempts: 20` spans about 8 hours. After the last one the message becomes a **dead letter**: kept, never purged, and replayable.

```ts
outbox.on("account.sync", async (payload) => {
  if (!isValid(payload)) throw new PermanentError("invalid payload"); // skip the retries
  await sync(payload);
});

const dead = await outbox.deadLetters();                 // newest failures, with lastError
for (const m of dead) console.log(m.topic, m.lastError);

await outbox.redrive(dead[0].id); // try one again
await outbox.redrive();           // or all of them
```

### 3 · Webhooks that arrive

#### Sending

```ts
import { generateSecret, sendWebhook } from "@rahulchoudhary05/durabolt";

const secret = generateSecret("standard"); // whsec_…  one per customer; store it

await sendWebhook(store, {
  url: "https://customer.example.com/hooks",
  event: "invoice.paid",
  payload: { invoiceId, amount },
  secret,
  maxAttempts: 20, // keep trying for about 8 hours
});
```

The webhook is stored, then signed and delivered by a running `Outbox`:

- Anything but a 2xx is retried, **redirects included**. `Retry-After` is honoured, and `410 Gone` stops at once.
- Signatures follow [Standard Webhooks](https://www.standardwebhooks.com), so customers can verify them **with an existing library in their own language**. durabolt's own `Durabolt-Signature` header is sent as well.

To send a webhook atomically with a database write, enqueue it in the transaction:

```ts
await store.transaction(async (tx) => {
  await tx.query("UPDATE invoices SET paid = true WHERE id = $1", [invoiceId]);
  await store.outboxEnqueue({ topic: "invoice.paid", payload: { invoiceId }, url, secret }, tx);
});
```

#### Receiving

Works for webhooks sent by durabolt *and* by any other Standard Webhooks sender.

```ts
// Next.js, Hono, …
import { verifyWebhookRequest } from "@rahulchoudhary05/durabolt/web";

export async function POST(request: Request) {
  const { body, id } = await verifyWebhookRequest(request, { secret }); // throws if invalid
  await once(store, `webhook:${id}`, () => handleEvent(JSON.parse(body)));
  return new Response();
}
```

```ts
// Express: a signature covers the exact bytes sent, so keep the raw body
import { verifyWebhook } from "@rahulchoudhary05/durabolt/express";

app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as any).rawBody = buf.toString("utf8");
    },
  }),
);
app.post("/hooks", verifyWebhook({ secret }), (req, res) => {
  res.sendStatus(200);
});
```

```ts
// Anywhere else
verifyStandardWebhook({ secret, body: rawBody, headers });
verify({ secret, body: rawBody, header: headers["durabolt-signature"] });
```

**Rotating a secret?** Every verifier accepts a list: `secret: [newSecret, oldSecret]`.

### 4 · Durable workflows and sagas

A checkout creates an order, charges a card, reserves stock and emails a receipt. If the process dies after the charge, what happens next?

```ts
import { runWorkflow } from "@rahulchoudhary05/durabolt";

const orderId = await runWorkflow(store, `checkout:${requestId}`, async (wf) => {
  const order = await wf.step("create-order", () => db.createOrder(cart));
  const charge = await wf.step("charge", () => stripe.charge(order.total));
  await wf.step("reserve-stock", () => inventory.reserve(order.items));
  await wf.step("send-receipt", () => email.sendReceipt(order, charge));
  return order.id;
});
```

Each finished step's result is saved. Run it again with the same id and it **continues at the first unfinished step**: `create-order` and `charge` return their stored results, and the work goes on at `reserve-stock`. No extra infrastructure, no extra tables.

#### Sagas: undo instead of resume

If you held a seat and took a payment but ticketing fails, the earlier work must be undone. Give steps a `compensate` handler:

```ts
await runWorkflow(store, `booking:${requestId}`, async (wf) => {
  const seat = await wf.step("hold-seat", () => seats.hold(flight), {
    compensate: (s) => seats.release(s.id),
  });
  const charge = await wf.step("charge", () => stripe.charge(price), {
    compensate: (c) => stripe.refund(c.id),
  });
  await wf.step("issue-ticket", () => tickets.issue(seat, charge)); // if this throws…
}, { onError: "compensate" });
// …the charge is refunded, then the seat is released.
```

| `onError` | On failure | Use it when |
|---|---|---|
| `"resume"` *(default)* | Keeps finished steps; running again continues from the failed one | The work can be finished later: provisioning, imports, delivery |
| `"compensate"` | Undoes finished steps in reverse order, then rethrows | Partial work must not remain: bookings, payments |

**Good to know**

- durabolt does not restart workflows by itself. Call `runWorkflow` again, for example from an outbox handler, which retries it for you.
- Step names must be unique within a run, and stable: they are how stored results are found.
- Step results must be JSON-serialisable. They are kept forever unless you pass `ttlMs`.
- A rolled-back run never moves forward again. Repeating it only finishes compensations that failed; use a new id to start over.
- If a compensation fails, you get a `WorkflowError` listing it in `compensationErrors`. Alert on that one.

### Putting it together

```text
POST /charge + Idempotency-Key
      │
      ▼
idempotency()  ── seen before? ──▶ replay the stored response
      │ new
      ▼
store.transaction()   order row + "order.paid" event   ── COMMIT, together
      │
      ▼
Outbox worker ──┬──▶ handler: confirmation email
                └──▶ signed webhook to the customer     ── retry ▸ dead letter ▸ redrive
```

Runnable versions are in [examples/](https://github.com/RahulChoudhary05/durabolt/tree/main/examples).

---

## Running in production

**Requirements:** Node.js 18+, PostgreSQL 14+, `pg`.

```ts
const store = new PostgresStore({
  connectionString: process.env.DATABASE_URL,
  poolConfig: { max: 20, connectionTimeoutMillis: 5_000 },
  onPoolError: (error) => console.error("postgres connection lost", error),
});
// or reuse your own pool: new PostgresStore({ pool })
```

### Workers

**Long-running process** (a server, or a dedicated worker on Kubernetes, ECS, Railway, Render):

```ts
const outbox = new Outbox(store, {
  concurrency: 10,   // parallel deliveries per worker
  batchSize: 20,     // messages claimed at a time
  leaseMs: 30_000,   // must exceed your slowest handler
  onDeadLetter: (message, error) => alertTeam(message, error),
  onError: (error) => console.error("outbox worker", error),
});
outbox.start();

process.on("SIGTERM", async () => {
  await outbox.stop(); // finishes the current batch
  await store.close();
});
```

**Serverless or cron** (Lambda, Vercel, Cloud Functions):

```ts
export async function handler() {
  const { delivered, retried, dead } = await new Outbox(store).processOnce();
  console.log({ delivered, retried, dead });
}
```

Run as many workers as you like: `FOR UPDATE SKIP LOCKED` keeps them from claiming the same message.

### Instant delivery

Messages emitted through a running `Outbox` are handled immediately. When the producer is a **different process**, workers find messages on the next poll (1 s), or at once with Postgres `LISTEN/NOTIFY`:

```ts
new PostgresStore({ connectionString, notify: true }); // in producers and workers
```

This holds one connection per worker and needs a direct connection, not a transaction-pooling PgBouncer. Polling continues underneath, so a missed notification only costs latency. `NOTIFY` briefly serialises commits, so leave it off at very high write rates.

### Monitoring and cleanup

```ts
app.get("/health", async (_req, res) => {
  const outbox = await store.outboxCounts(); // { pending, delivered, dead }
  res.json({ status: outbox.dead > 10 ? "degraded" : "healthy", outbox });
});

// Daily: drop delivered messages after 7 days, and expired idempotency keys.
await store.purge({ deliveredOlderThanMs: 7 * 24 * 60 * 60 * 1000 });
```

A growing `pending` means too few workers or a slow receiver. Any `dead` deserves a look.

### Checklist

- [ ] `scope` includes the user or tenant on multi-user endpoints
- [ ] The same idempotency key is passed on to providers that support one (Stripe, Adyen, …)
- [ ] `leaseMs` is longer than your slowest handler
- [ ] `onDeadLetter` and `onError` reach someone
- [ ] `purge()` runs on a schedule
- [ ] Servers are NTP-synced, as workers compare timestamps
- [ ] Customer-supplied webhook URLs go through an [egress proxy](#security)

---

## How it works

```text
             your application
                    │
  ┌─────────────────┴──────────────────┐
  │ once() · Outbox · webhooks ·       │   plain functions, no framework
  │ runWorkflow() · HTTP adapters      │
  └─────────────────┬──────────────────┘
              Store interface              the only coupling point
          ┌─────────┴─────────┐
     MemoryStore        PostgresStore ──▶ durabolt_idempotency, durabolt_outbox
     dev and tests      production
```

**Idempotency key**

```text
(none) ──reserve──▶ pending ──success──▶ completed ──TTL──▶ (none)
                       ├──error──▶ (none)
                       └──no heartbeat for staleAfterMs──▶ taken over
```

- Reserving, or reading a stored result, is one `INSERT … ON CONFLICT` round trip.
- Every reservation has a **fencing token**: a stalled process that wakes up late cannot overwrite or release its successor's reservation.

**Outbox message**

```text
pending ──claim (lease)──▶ in flight ──2xx / handler returns──▶ delivered
   ▲                           ├──error──▶ back to pending, after backoff
   └── lease expires ◀─crash───┤
                               └──attempts used up, 410, PermanentError──▶ dead ──redrive()──▶ pending
```

- A crashed worker needs no coordinator. Its lease runs out and another worker takes the message.
- A worker whose lease has expired cannot overturn the outcome recorded by the next one.

**Webhook signatures**

```text
webhook-signature:   v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">     Standard Webhooks
Durabolt-Signature:  t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">
```

The timestamp is part of what is signed, so an old request cannot be replayed outside the tolerance window (5 minutes).

<details>
<summary><b>Postgres schema</b> (created by <code>migrate()</code>)</summary>

```sql
CREATE TABLE IF NOT EXISTS durabolt_idempotency (
  key         TEXT PRIMARY KEY,
  status      TEXT NOT NULL,
  response    JSONB,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  expires_at  BIGINT
);

CREATE TABLE IF NOT EXISTS durabolt_outbox (
  id           TEXT PRIMARY KEY,
  topic        TEXT NOT NULL,
  payload      JSONB,
  headers      JSONB NOT NULL DEFAULT '{}'::jsonb,
  status       TEXT NOT NULL DEFAULT 'pending',
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 10,
  available_at BIGINT NOT NULL,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  last_error   TEXT,
  url          TEXT,
  secret       TEXT
);

CREATE INDEX IF NOT EXISTS durabolt_outbox_ready_idx
  ON durabolt_outbox (status, available_at);
```

</details>

### Tested by breaking it

The [chaos suite](https://github.com/RahulChoudhary05/durabolt/tree/main/chaos) runs against a real Postgres:

| Scenario | What it checks |
|---|---|
| **`kill -9` mid-delivery** | The lease expires and another worker delivers the message |
| **Many workers at once** | No deadlocks, no message left behind |
| **Clock skew** | Claiming and signature checks hold within tolerance |
| **Network failure** | Dropped connections and 500s are rescheduled, never marked delivered |

```bash
export DATABASE_URL=postgres://localhost/throwaway_db
npm run test:chaos:install   # once
npm run test:chaos
```

### Bring your own database

Implement the [`Store`](https://github.com/RahulChoudhary05/durabolt/blob/main/src/types.ts) interface for MySQL, SQLite, CockroachDB or anything with atomic upserts and row locking. Then check it with the same conformance suite the built-in stores pass, in any test framework:

```ts
import * as vitest from "vitest"; // or node:test, or @jest/globals
import { conformanceSuite } from "@rahulchoudhary05/durabolt/conformance";

conformanceSuite({ name: "MyStore", factory: () => new MyStore(), runner: vitest });
```

---

## Performance

Postgres 17 on a Windows laptop, with client and server on the same machine:

| | 0.1.5 | 0.1.6 | |
|---|---:|---:|---|
| Deliver 100 webhooks to a 50 ms endpoint, one worker | 6.5 s | **0.67 s** | parallel delivery |
| `emit()` to handler, idle worker | 820 ms | **17 ms** | no waiting for a poll |
| Queries while 10 duplicates wait on a 1 s call | 197 | **22** | shared in-process |
| `once()` replay | 1,311/s | **1,673/s** | 1 query, was 3 |
| `once()` new key | 819/s | 753/s | 2 queries, was 3 |

A new key is no faster here, where a round trip costs almost nothing. The saved query matters when the database is across a network. Measure your own setup with [`benchmark/postgres.mjs`](https://github.com/RahulChoudhary05/durabolt/blob/main/benchmark/postgres.mjs).

---

## Security

| Concern | What durabolt does |
|---|---|
| Forged signatures | HMAC-SHA256; empty secrets are rejected; `generateSecret()` gives 256 bits of randomness |
| Replayed requests | The timestamp is signed, and rejected outside the tolerance window |
| Timing attacks | Signatures are compared with `timingSafeEqual()` |
| Redirect tricks | Webhook redirects are never followed |

**Your side of it**

- **Customer-supplied URLs (SSRF):** durabolt posts to whatever URL you store. Send that traffic through an egress proxy (`new Outbox(store, { fetchImpl })`) or an isolated network, so it cannot reach internal services.
- Signing authenticates; it does not encrypt. Use HTTPS, and TLS to Postgres.
- Webhook secrets are stored in `durabolt_outbox` so that retries can be signed. Protect that table like any credential.

**Supply chain**

- **Zero runtime dependencies**, and one optional peer: `pg`.
- **No install scripts**, no `eval`, no shell, no file access, no environment variables read.
- Readable, unminified output, published from CI with [npm provenance](https://docs.npmjs.com/generating-provenance-statements).
- Security scanners report "network access". That is the webhook `POST` you ask for; nothing else leaves your process.

Found a vulnerability? See [SECURITY.md](https://github.com/RahulChoudhary05/durabolt/blob/main/SECURITY.md).

---

## How it compares

| | **durabolt** | pg-boss / graphile-worker | Temporal / Restate | Svix |
|---|:---:|:---:|:---:|:---:|
| Runs on | Your Postgres | Your Postgres | Its own server or cloud | SaaS or its own server |
| Enqueue inside your transaction | ✅ | ✅ | ❌ | ❌ |
| `Idempotency-Key` middleware for your own routes | ✅ | ❌ | ❌ | ❌ |
| Signed webhook delivery | ✅ | ❌ | ❌ | ✅ |
| Resumable workflows and sagas | ✅ Basic | ❌ | ✅ Full: timers, signals, UI | ❌ |
| Cron, priorities, job queues | ❌ | ✅ | Partly | ❌ |
| Customer-facing webhook portal | ❌ | ❌ | ❌ | ✅ |

**Use durabolt when** you handle payments, orders, emails, third-party APIs or outbound webhooks in a Node.js app on Postgres, and don't want to run a broker for it.

**Choose something else for**

- cron schedules, priorities or rate-limited queues: [pg-boss](https://github.com/timgit/pg-boss) or [graphile-worker](https://github.com/graphile/worker)
- long-running workflows with timers and signals: [Temporal](https://temporal.io) or [Restate](https://restate.dev)
- streaming events to many consumers: Kafka
- strict message ordering: durabolt claims oldest-first, but delivers in parallel

---

## FAQ

**At-least-once: so can I still get duplicates?**
At the delivery layer, yes. No system can avoid that across two independent machines. The event is not lost, and `once()` with the message id turns a second delivery into a no-op.

**Why not a message queue?**
A queue delivers messages, but cannot commit together with your database write. You would still need an outbox in front of it.

**Is it production-ready?**
It is young (0.x) and built on well-understood Postgres patterns, and its failure handling is tested against a real database. Read the [checklist](#checklist), run the chaos suite on your own setup, and pin the version.

**Can I use it without Postgres?**
For development, yes: `MemoryStore`. For production, implement `Store` for your database.

**Does it work with Prisma, Drizzle, Knex or TypeORM?**
`once()`, webhooks and workflows are independent of your ORM. For `emitWithin`, wrap the ORM transaction's raw-query method as `{ query(text, params) }` returning `{ rows }`.

**Do I need to migrate when upgrading to 0.1.6?**
No schema change. A few defaults changed; see the [changelog](https://github.com/RahulChoudhary05/durabolt/blob/main/CHANGELOG.md).

---

## API reference

| Import | Exports |
|---|---|
| `@rahulchoudhary05/durabolt` | `once` · `Outbox` · `runWorkflow` · `sendWebhook` · `deliverWebhook` · `verify` · `verifyStandardWebhook` · `generateSecret` · `sign` · `buildSignatureHeader` · `parseSignatureHeader` · `MemoryStore` · `backoff` · `sleep` · `generateId` · `VERSION` · errors · types |
| `…/durabolt/postgres` | `PostgresStore` |
| `…/durabolt/express` | `idempotency` · `verifyWebhook` |
| `…/durabolt/web` | `withIdempotency` · `verifyWebhookRequest` |
| `…/durabolt/conformance` | `conformanceSuite` |

<details>
<summary><b><code>once()</code> options</b></summary>

| Option | Default | Meaning |
|---|---|---|
| `ttlMs` | 24 hours | How long a result is kept after it completes; `null` = forever |
| `waitForPendingMs` | 10 s | How long a duplicate waits before `IdempotencyConflictError` |
| `staleAfterMs` | 30 s | Silence after which a crashed holder's key can be taken over; `null` = never |
| `heartbeatIntervalMs` | ⅓ of `staleAfterMs` | How often a running call refreshes its reservation |
| `pollIntervalMs` | 50 ms | First poll interval when waiting on another process; backs off to 10× |

</details>

<details>
<summary><b><code>Outbox</code> options and methods</b></summary>

| Option | Default | Meaning |
|---|---|---|
| `concurrency` | 10 | Parallel deliveries; `1` = one at a time |
| `batchSize` | 20 | Messages claimed per pass |
| `pollIntervalMs` | 1 s | Delay between polls |
| `leaseMs` | 30 s | How long a claimed message is hidden from other workers |
| `httpTimeoutMs` | 10 s | Timeout per webhook attempt |
| `backoff` | `{ baseMs: 1000, factor: 2, maxMs: 3600000, jitter: 0.2 }` | Retry schedule |
| `fetchImpl` | global `fetch` | For proxies and tests |
| `onDeadLetter` | – | A message ran out of attempts |
| `onError` | – | The worker itself failed, e.g. database unreachable |

| Method | |
|---|---|
| `on(topic, handler)` | Register a handler |
| `emit(topic, payload, options?)` | Store an event |
| `emitWithin(tx, topic, payload, options?)` | Store an event inside a transaction |
| `start()` / `stop()` | Run, or gracefully stop, the background worker |
| `processOnce()` | Deliver one batch → `{ claimed, delivered, retried, dead }` |
| `deadLetters(limit?)` / `redrive(ids?)` | Inspect and replay failed messages |
| `wake()` | Check for messages now |

</details>

<details>
<summary><b>Errors</b> (all extend <code>DuraboltError</code>)</summary>

| Error | When |
|---|---|
| `IdempotencyConflictError` | A duplicate waited longer than `waitForPendingMs` |
| `ResultPersistenceError` | The operation succeeded, but its result could not be saved. Do not repeat it blindly; see `error.result` |
| `SignatureVerificationError` | Missing, invalid or expired signature |
| `DeliveryError` | A webhook receiver did not answer 2xx; see `error.status` |
| `NoHandlerError` | No handler for a topic |
| `PermanentError` | *Thrown by you* to dead-letter a message without retries |
| `WorkflowError` | Invalid step name, a rolled-back run, or failed compensations |

</details>

---

## Contributing

```bash
npm install
npm run typecheck && npm run build && npm test
```

Issues and pull requests are welcome; a Fastify adapter and MySQL or SQLite stores would be great additions. See [CONTRIBUTING.md](https://github.com/RahulChoudhary05/durabolt/blob/main/CONTRIBUTING.md), the [changelog](https://github.com/RahulChoudhary05/durabolt/blob/main/CHANGELOG.md) and the [design notes](https://github.com/RahulChoudhary05/durabolt/blob/main/docs/design-0.1.6.md).

If durabolt saved you from a double charge, a ⭐ on [GitHub](https://github.com/RahulChoudhary05/durabolt) helps others find it.

## License

MIT © Rahul Choudhary
