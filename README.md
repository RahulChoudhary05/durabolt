# durabolt

[![npm version](https://img.shields.io/npm/v/@rahulchoudhary05/durabolt.svg)](https://www.npmjs.com/package/@rahulchoudhary05/durabolt)
[![npm provenance](https://img.shields.io/badge/npm-provenance-blue)](https://docs.npmjs.com/generating-provenance-statements)
[![runtime dependencies](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)](https://www.npmjs.com/package/@rahulchoudhary05/durabolt?activeTab=dependencies)
[![types](https://img.shields.io/badge/types-included-blue)](https://www.npmjs.com/package/@rahulchoudhary05/durabolt)
[![license](https://img.shields.io/npm/l/@rahulchoudhary05/durabolt.svg)](./LICENSE)

**Your database already runs 24/7. Let it run your side-effects too.**

durabolt is a zero-dependency Node.js library that makes risky backend operations — charges, emails, third-party API calls, webhooks — safe, correct, and self-healing, using nothing but the database you're already running.

No broker. No workflow cluster. No SaaS you have to trust with your event stream. Just Postgres (or an in-memory store while you're building) — the boring, battle-tested piece of infrastructure that's already sitting in your stack, doing a third job it was always capable of doing.

It ships three small, composable primitives — and, new in `0.1.5`, a durable
workflow runner that chains them into multi-step operations that survive a
crash. You don't adopt a platform — you `npm install` a function and call it
where you need it:

| Primitive | One-liner |
|---|---|
| 🔁 `once()` | Retries never duplicate side-effects. Exactly-once, guaranteed. |
| 📤 `Outbox` | Your write and your event commit — or roll back — together. Always. |
| 🔐 Webhooks | Signed, retried, dead-lettered HTTP delivery you can actually trust. |
| 🧩 `runWorkflow()` | Multi-step operations that resume after a crash, with optional saga rollback. |

```bash
npm install @rahulchoudhary05/durabolt
# production store (peer dependency):
npm install pg
```

Requires Node.js 18+ (uses the global `fetch` and Web Crypto-grade primitives).

---

## The idea behind it

Distributed systems textbooks call this "exactly-once delivery," "the transactional outbox pattern," and "reliable webhook delivery" — three separate research topics with three separate chapters. In practice, they're the same problem wearing different clothes: **an operation and its side-effect need to behave as one atomic thing, even though a network, a process, or a downstream server can die in the middle.**

Most teams solve this the hard way — once, badly, under production pressure, the first time a customer gets double-charged. durabolt is that fix, written once, correctly, and packaged so you never have to write it again. It doesn't ask you to change how you think about your architecture. It asks you to wrap the risky part of your code in a function call.

## The three bugs it exists to kill

Any backend that touches money, messaging, or third-party APIs eventually hits these. Not "might." Eventually.

### 1. The retry that charges twice

A client sends a request. The server does the work — successfully. But the response never makes it back: a network blip, a proxy timeout, a phone that lost signal for two seconds. The client did nothing wrong. It retried, exactly as it's supposed to. Except now your payment gateway has processed the same charge twice, and you're the one explaining the refund to an angry customer.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    participant P as Payment Gateway
    C->>S: POST /charge
    S->>P: charge $50
    P-->>S: success
    Note over C,S: response lost in transit — client times out
    C->>S: POST /charge (retry)
    S->>P: charge $50 — again
    P-->>S: success
    S-->>C: 200 OK
    Note over P: 🔴 customer charged TWICE
```

**The fix:** `once()` stores the result of the first successful call, keyed by an idempotency key you choose. The retry doesn't re-run the side-effect — it just reads back the stored result and returns it, as if nothing happened twice.

### 2. The dual-write bug

You save a row. You also need to tell the world about it — send a confirmation email, publish an event, notify another service. Those are two separate operations against two separate systems, and there's a gap of real wall-clock time between them. Your process dies in that gap — an OOM kill, a deploy, a crashed container — and now your database says the order exists, but nobody downstream ever heard about it. Or it happens the other way around: the email goes out, and then the database write fails and rolls back. Either way, **your data and your event stream have quietly drifted apart, and nothing in your system knows it happened.**

```mermaid
sequenceDiagram
    participant App
    participant DB as Database
    participant Mail as Email Service
    App->>DB: BEGIN TX
    App->>DB: INSERT INTO orders
    App->>Mail: SEND email
    Note over App: 🔴 process crashes right here
    Note over DB: order row saved
    Note over Mail: email NEVER sent — data and events have drifted apart
```

**The fix:** `Outbox.emitWithin(tx, ...)` inserts the event as a row **inside the same database transaction** as your write. There is no gap anymore — the order and the event either both commit or both roll back, because they're the same transaction. A background worker then picks up committed events and delivers them, independently, after the fact.

### 3. The webhook that vanishes

You POST an event to a customer's endpoint. Their server happens to be down for four seconds — a deploy, a restart, whatever. Your request fails. Nobody retries it. Nobody logs it anywhere durable. Nobody can replay it later. **The event is just gone**, and the first you'll hear about it is a support ticket asking why their integration silently stopped working three days ago.

```mermaid
sequenceDiagram
    participant Sender
    participant Receiver as Receiver (down)
    Sender->>Receiver: POST /webhook
    Note over Receiver: server happens to be down
    Receiver--xSender: connection error
    Note over Sender,Receiver: 🔴 event LOST forever — no retry, no replay, no audit trail
```

**The fix:** `sendWebhook()` doesn't send synchronously and hope. It durably enqueues the delivery as an outbox message first. A worker signs it, sends it, and if it fails, retries with exponential backoff — automatically, without you writing retry logic. Only after `maxAttempts` genuinely-failed deliveries does the message move to a dead-letter state, where you get to inspect and replay it manually. Every attempt is recorded, so "did we actually send this?" is always an answerable question.

## Why this instead of the usual answers

Every team eventually reaches for one of three things to fix the bugs above. Each comes with a real cost.

| | Message broker / workflow engine | SaaS webhook platform | **durabolt** |
|---|:---:|:---:|:---:|
| Extra infrastructure to run & operate | Required | N/A | **None — reuses your DB** |
| Your data leaves your infrastructure | No | Yes | **Never** |
| Time to a working first integration | Days | Hours | **Minutes** |
| Core runtime dependencies | Heavy SDK | SDK required | **Zero** |
| How you adopt it | All-or-nothing platform | Platform lock-in | **One function, incrementally** |
| What you're trusting | A cluster you now operate | A vendor with your event data | **Postgres — infrastructure you already trust** |

durabolt isn't trying to be a workflow engine or replace Temporal for genuine cross-service saga orchestration with compensating rollbacks — that's a real, different problem. It's solving the much more common case: *"I need this one write and this one side-effect to be atomic, and I need this one HTTP call to actually arrive."*

---

## Quick start

### 1 · Exactly-once idempotency

Never double-charge a card, double-send an email, or double-call a third-party API when a client retries.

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

What actually happens when you call this:

1. `once()` tries to atomically **reserve** the key (`INSERT ... ON CONFLICT` in Postgres, a `Map` check in memory). Only one caller can win this race.
2. The winner executes `fn()`. Everyone else who shows up with the *same* key while it's running doesn't re-execute anything — they **poll the store every 50ms** and share the winner's eventual result.
3. If `fn()` succeeds, the result is stored and returned to everyone waiting on it.
4. If `fn()` throws, the key is **released**, not left dangling — so the next honest retry gets a clean shot at actually running the operation.
5. Stored results expire on a TTL you choose. After that window, the same key is fair game to run again.

### 2 · Transactional outbox — kill the dual-write bug

> **Note:** `tx.query(...)` runs raw SQL, so this atomic example requires the
> `PostgresStore` (`import { PostgresStore } from "@rahulchoudhary05/durabolt/postgres"`).
> `MemoryStore` has no SQL layer — use it for the idempotency and webhook
> primitives in dev, and switch to Postgres to exercise the transactional outbox.

```ts
import { Outbox } from "@rahulchoudhary05/durabolt";

const outbox = new Outbox(store);
outbox.on("order.created", async (payload) => {
  await sendConfirmationEmail(payload);
});
outbox.start(); // background worker; or call outbox.processOnce() from cron/serverless

// Your write and the event commit or roll back together — atomically.
await store.transaction(async (tx) => {
  await tx.query("INSERT INTO orders (id, total) VALUES ($1, $2)", [id, total]);
  await outbox.emitWithin(tx, "order.created", { orderId: id, total });
});
```

What actually happens: the event row lands in `durabolt_outbox` **inside the same transaction** as your `orders` insert. Roll back the transaction for any reason and the event was never enqueued in the first place. After commit, the background worker (or your own cron job calling `processOnce()`) picks the event up and delivers it — at-least-once, so make your handler idempotent (it's usually one `once()` call away).

### 3 · Reliable, signed webhooks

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

A webhook send is, under the hood, just an outbox message with a `url` and `secret` attached — it rides the exact same delivery machinery described above.

### Putting all three together — a realistic flow

```mermaid
flowchart LR
    REQ["Client POSTs<br/>/charge with<br/>Idempotency-Key"] --> ONCE["once(): reserve key,<br/>skip if already handled"]
    ONCE --> TX["store.transaction():<br/>write order row +<br/>emitWithin(tx, 'order.paid')"]
    TX --> COMMIT["COMMIT —<br/>order + event, atomically"]
    COMMIT --> WORKER["Outbox worker<br/>picks up event"]
    WORKER --> EMAIL["in-process handler:<br/>send confirmation email"]
    WORKER --> HOOK["sendWebhook():<br/>notify customer's endpoint"]

    style REQ fill:#EEF2FF,stroke:#6366F1,color:#312E81
    style ONCE fill:#DBEAFE,stroke:#3B82F6,color:#1E3A8A
    style TX fill:#DCFCE7,stroke:#22C55E,color:#14532D
    style COMMIT fill:#DCFCE7,stroke:#22C55E,color:#14532D
    style WORKER fill:#F3E8FF,stroke:#A855F7,color:#581C87
    style EMAIL fill:#FEF3C7,stroke:#F59E0B,color:#78350F
    style HOOK fill:#FEF3C7,stroke:#F59E0B,color:#78350F
```

A retried request never double-charges (`once()`), the charge and the "notify everyone" event can never drift apart (`Outbox`), and the outbound notification to your customer is durable and provably sent (`Webhooks`). Three failure modes, three primitives, one small amount of code.

---

## Durable workflows — new in 0.1.5

`once()` makes a *single* side-effect exactly-once. Real operations are rarely a single step, though — a checkout *creates an order, charges a card, reserves stock, and emails a receipt*. If your process dies after the charge but before the receipt, what happens next?

`runWorkflow()` answers that. It chains steps into **one durable unit**: every step runs at most once, its result is persisted, and if the process crashes half-way, **re-running with the same `runId` resumes from the exact step that hadn't finished** — completed steps replay their stored results instead of re-executing. This is "durable execution" (the idea behind Temporal and Restate) delivered as a plain function call, with **no extra infrastructure and no new database tables** — it's built entirely on top of `once()`, so it runs on every store (in-memory, Postgres, or your own).

```ts
import { runWorkflow } from "@rahulchoudhary05/durabolt";

const orderId = await runWorkflow(store, `checkout:${requestId}`, async (wf) => {
  const order  = await wf.step("create-order", () => db.createOrder(cart));
  const charge = await wf.step("charge",       () => stripe.charge(order.total));
  await wf.step("reserve-stock", () => inventory.reserve(order.items));
  await wf.step("send-receipt",  () => email.sendReceipt(order, charge));
  return order.id;
});
```

If the worker is killed right after `charge` succeeds, the next run of the same `checkout:<requestId>` **does not charge again** — it replays the stored `create-order` and `charge` results and continues at `reserve-stock`. The card is charged exactly once no matter how many times the workflow is retried.

### Sagas — automatic rollback with `onError: "compensate"`

Some steps can't just be "resumed" — if you've reserved a seat and taken a payment but ticketing fails, you need to *undo* the earlier work. Give a step a `compensate` handler and run the workflow in saga mode: on failure, durabolt runs the compensations of the completed steps **in reverse order**, each exactly-once.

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
// …durabolt refunds the charge, then releases the seat — automatically.
```

### The two failure strategies

| `onError` | On failure it… | Use it when |
|---|---|---|
| `"resume"` *(default)* | keeps completed steps and rethrows, so a re-run **continues from the failed step** | the operation is safe to finish later (retryable delivery, provisioning, ETL) |
| `"compensate"` | runs each completed step's `compensate` **in reverse**, then rethrows | partial work must be **undone** if the whole thing can't complete (bookings, payments, multi-service transactions) |

### Good to know

- **Step names must be unique within a run** and should be stable — the name is how a step's result is found on replay. Renaming a step means it will run again.
- **Step results must be JSON-serialisable** (they're persisted by the store), just like `once()`.
- **Results are kept forever by default** (`ttlMs: null`) — a step is durable execution state, not a short-lived cache. Pass `ttlMs` per step or per run to age them out.
- **A compensated run is terminal.** After a saga rolls back, start a *new* `runId` to try the business operation again — this avoids ever double-compensating.
- When a compensation itself throws, `runWorkflow` rejects with a **`WorkflowError`** whose `cause` is the original failure and whose `compensationErrors` lists exactly which rollbacks failed, so you can alert on a possibly-inconsistent state.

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
  res.sendStatus(200);
});
```

The raw-body capture in `express.json({ verify })` matters: signature verification needs the exact bytes that were sent, not a re-serialized version of parsed JSON, or the HMAC won't match. A full runnable demo lives in `examples/express-payments.ts`.

---

## Running this in production

### Prerequisites

- Node.js 18+
- PostgreSQL 14+
- `pg` peer dependency installed

### Setup

```ts
import { PostgresStore } from "@rahulchoudhary05/durabolt/postgres";

const store = new PostgresStore({
  connectionString: process.env.DATABASE_URL,
  poolConfig: {
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  },
});

await store.migrate(); // creates durabolt_idempotency + durabolt_outbox, safe on every boot
```

You can also pass an existing pool: `new PostgresStore({ pool })`.

### Deploying the outbox worker

**Background loop (single process)** — best for single-server apps and development:
```ts
const outbox = new Outbox(store);
outbox.start(); // polls every 1s
```

**`processOnce()` on a cron/serverless schedule** — best for AWS Lambda, Cloud Functions, Vercel:
```ts
export async function handler() {
  const outbox = new Outbox(store);
  const result = await outbox.processOnce();
  console.log(`Delivered ${result.delivered}, retried ${result.retried}`);
}
```

**Dedicated worker process** — best for Kubernetes, ECS, Railway, Render:
```ts
const outbox = new Outbox(store, {
  batchSize: 50,
  pollIntervalMs: 500,
  onDeadLetter: (msg, err) => {
    console.error(`[ALERT] Message ${msg.id} dead-lettered:`, err);
  },
  onError: (err) => console.error(`[ALERT] Outbox worker error:`, err),
});

outbox.start();

process.on("SIGTERM", async () => {
  await outbox.stop();
  await store.close();
  process.exit(0);
});
```

**Recommended: 2–4 workers per outbox.** `FOR UPDATE SKIP LOCKED` means multiple workers can safely run at once — no coordination code needed.

### Monitoring

| Metric | How to check | What it means |
|---|---|---|
| Pending messages | `store.outboxCounts().pending` | Messages waiting for delivery |
| Dead messages | `store.outboxCounts().dead` | Messages that exhausted retries |
| Delivery rate | Count `processOnce().delivered` over time | Throughput |
| Retry rate | Count `processOnce().retried` over time | Downstream health |

```ts
app.get("/health", async (req, res) => {
  const counts = await store.outboxCounts();
  res.json({ status: counts.dead > 10 ? "degraded" : "healthy", outbox: counts });
});
```

### Backup and recovery

durabolt's data lives in your own Postgres database, so ordinary Postgres backup procedures apply. To re-drive dead-lettered messages: query `SELECT * FROM durabolt_outbox WHERE status = 'dead'`, fix whatever caused the failure, then reset those rows to `status = 'pending', attempts = 0`.

### Crash recovery for in-flight keys

If a process reserves an idempotency key and then dies mid-operation, that key must not stay locked until its result TTL (default 24h). `once()` guards against this: while your `fn` runs it **heartbeats** the reservation, and a caller that finds a reservation untouched past `staleAfterMs` (default 30s) may reclaim it and run the operation. Tune it to sit safely above your slowest operation:

```ts
await once(store, key, fn, { staleAfterMs: 60_000 }); // reclaim after 60s of silence
```

The Express `idempotency()` middleware exposes the same `staleAfterMs` option, but the HTTP path does not heartbeat — set it above your longest request time, or leave it unset to keep a key reserved until its TTL.

### Retention / cleanup

Delivered outbox rows and expired idempotency records accumulate over time. Both stores expose `purge()` — run it periodically (cron, or `processOnce()`-adjacent) to keep the tables lean. Dead-lettered messages are **never** purged, so you can always inspect and replay them.

```ts
const { outboxDeleted, idempotencyDeleted } = await store.purge({
  deliveredOlderThanMs: 7 * 24 * 60 * 60 * 1000, // drop delivered rows after 7 days
  expiredIdempotency: true,                       // drop expired idempotency records
});
```

### Security in production

- Always use TLS for Postgres connections.
- Store `WEBHOOK_SECRET` in environment variables or a secrets manager, and rotate it periodically.
- Use a read replica for monitoring queries if your outbox table gets large.
- Size `poolConfig.max` to what your Postgres instance can actually support.

---

## How the internals actually work

```mermaid
flowchart TB
    APP["Your Application"]

    subgraph CORE["Durabolt Core"]
        ONCE["once()<br/>Idempotency Wrapper"]
        OUTBOX["Outbox<br/>Worker + Emitter"]
        HOOKS["Webhooks<br/>sign · verify · deliver"]
        IFACE["Store Interface (pluggable)"]
        ONCE --> IFACE
        OUTBOX --> IFACE
        HOOKS --> IFACE
    end

    APP --> CORE
    IFACE --> MEM["MemoryStore<br/>dev / tests"]
    IFACE --> PG["PostgresStore<br/>production"]
    PG --> DB[("PostgreSQL<br/>durabolt_idempotency<br/>durabolt_outbox")]

    style APP fill:#EEF2FF,stroke:#6366F1,stroke-width:2px,color:#1E1B4B
    style CORE fill:#F8FAFC,stroke:#94A3B8,stroke-width:1px,color:#0F172A
    style ONCE fill:#DBEAFE,stroke:#3B82F6,color:#1E3A8A
    style OUTBOX fill:#DCFCE7,stroke:#22C55E,color:#14532D
    style HOOKS fill:#FEF3C7,stroke:#F59E0B,color:#78350F
    style IFACE fill:#F1F5F9,stroke:#64748B,color:#0F172A
    style MEM fill:#F3E8FF,stroke:#A855F7,color:#581C87
    style PG fill:#E0F2FE,stroke:#0EA5E9,color:#0C4A6E
    style DB fill:#0EA5E9,stroke:#0369A1,color:#FFFFFF
```

| Layer | Responsibility |
|---|---|
| **Primitives** (`once`, `Outbox`, webhooks) | Business-logic safety guarantees. Pure functions and classes — framework-agnostic. |
| **Store interface** (`Store` type) | The one abstract persistence contract everything else is built on. Swap implementations without touching business code. |
| **MemoryStore** | In-process `Map`-backed store. Zero dependencies. For unit tests, demos, and single-process local dev — not for production. |
| **PostgresStore** | The production store, built on a `pg` pool. Atomic `INSERT ... ON CONFLICT` for idempotency, `FOR UPDATE SKIP LOCKED` for safe multi-worker outbox draining. |
| **Express adapter** | Drop-in middleware — `idempotency()` and `verifyWebhook()`. |

The **Store interface is the only coupling point** in the entire system. Everything above it — idempotency logic, outbox semantics, webhook signing — is plain business logic that doesn't know or care whether it's talking to Postgres or an in-memory `Map`. That's what makes `MemoryStore` a legitimate testing tool: your tests exercise the exact same code paths production does, just against a faster, disposable backend.

### Idempotency — the full picture

```mermaid
stateDiagram-v2
    [*] --> null: key doesn't exist / expired
    null --> pending: idempotencyBegin()
    pending --> completed: fn() succeeds
    pending --> null: fn() throws — key released
    completed --> [*]
```

- **Atomic reservation** via `INSERT ... ON CONFLICT` (Postgres) or a `Map.has` check (Memory) — only one caller can ever win.
- **Concurrent-duplicate coalescing** — a second caller with the same key polls the store and shares the first call's eventual result, instead of failing or re-running anything.
- **Fail-release** — a thrown error deletes the reservation, so the *next* attempt gets a clean run instead of being permanently blocked.
- **TTL expiry** — results aren't kept forever; past the TTL, the key becomes available for reuse.

### Transactional outbox — the full picture

```mermaid
stateDiagram-v2
    [*] --> pending: enqueued in TX
    pending --> claimed: worker leases (SKIP LOCKED)
    claimed --> delivered: success
    claimed --> pending: failure — reschedule (backoff)
    claimed --> dead: attempts exhausted
    delivered --> [*]
    dead --> [*]: manual inspection / replay
```

- **No dual-write bug, by construction** — the outbox insert lives inside your own transaction. Roll it back and the event simply never existed.
- **At-least-once delivery** — pair it with `once()` or the `Durabolt-Id` header to make handlers idempotent.
- **Lease-based claiming** — `FOR UPDATE SKIP LOCKED` locks due messages from other workers for the lease duration. A crashed worker's lease simply times out and someone else picks the message back up.
- **Exponential backoff with jitter** — `baseMs * factor^(attempt-1)`, randomized so a burst of failures doesn't hammer a downstream endpoint in lockstep.
- **Dead-letter queue** — after `maxAttempts` genuine failures, the message moves to `dead` and `onDeadLetter` fires.

### Webhooks — the full picture

Signature format:
```
Durabolt-Signature: t=<unix_seconds>,v1=<hmac_hex>
hmac = HMAC-SHA256(secret, "<t>.<body>")
```

- **HMAC-SHA256** proves the sender knows a shared secret, with no public-key infrastructure needed.
- **The timestamp is signed, not just attached** — a captured old request can't be replayed later, because a stale `t` fails the tolerance check.
- **`timingSafeEqual()` for comparison** — closes the timing side-channel a naive `===` would leak.
- **A tolerance window** (default 300s) absorbs normal clock drift between sender and receiver without meaningfully weakening replay protection.

---

## Storage layer

### The `Store` interface

```typescript
interface Store {
  migrate(): Promise<void>;
  close(): Promise<void>;

  // Idempotency
  idempotencyBegin(key: string, ttlMs: number | null): Promise<IdempotencyBeginResult>;
  idempotencyComplete(key: string, response: unknown): Promise<void>;
  idempotencyFail(key: string): Promise<void>;
  idempotencyGet(key: string): Promise<IdempotencyRecord | null>;

  // Outbox
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  outboxEnqueue(message: NewOutboxMessage, tx?: Tx): Promise<OutboxMessage>;
  outboxClaim(limit: number, now: number, leaseMs: number): Promise<OutboxMessage[]>;
  outboxMarkDelivered(id: string): Promise<void>;
  outboxReschedule(id: string, attempts: number, availableAt: number, error: string): Promise<void>;
  outboxMarkDead(id: string, attempts: number, error: string): Promise<void>;
  outboxGet(id: string): Promise<OutboxMessage | null>;
  outboxCounts(): Promise<OutboxCounts>;
}
```

This interface is the only coupling in the whole system. Implement it against any SQL database with row-level locking, and you get durabolt on your own infrastructure, not just Postgres.

### Postgres schema (auto-created by `migrate()`)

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

Two tables. That's the entire durability layer. No schema migrations to coordinate with a broker — it lives right next to the tables it's protecting.

### Store Conformance Kit

`@rahulchoudhary05/durabolt/conformance` exports a reusable test suite that validates any `Store` implementation against the full contract:

```ts
import { conformanceSuite } from "@rahulchoudhary05/durabolt/conformance";
import { MyStore } from "./my-store";

conformanceSuite({ name: "MyStore", factory: () => new MyStore() });
```

> The kit is built on [Vitest](https://vitest.dev). Vitest is an **optional peer
> dependency** — it is not bundled into durabolt and adds nothing to a normal
> install; you only need it in your own dev dependencies (which you already have
> if you write Vitest tests) to run the suite.

It runs the idempotency lifecycle (reserve, complete, fail, expire, concurrent-begin) and the full outbox lifecycle (enqueue, claim, deliver, reschedule, dead-letter, counts) against your implementation. This is what turns "bring your own database" from a documentation promise into a provable guarantee — anyone can implement `Store` for MySQL, SQLite, or CockroachDB and prove it works by running this suite, without needing anyone to personally vouch for it.

### Why Postgres instead of standing up a queue?

| Requirement | Queue (RabbitMQ, SQS) | Postgres (durabolt) |
|---|---|---|
| Transactional atomicity with your writes | Needs extra coordination — this *is* the outbox pattern, bolted on | Native — literally the same transaction |
| Crash-safe claiming | Built-in ack/nack | Lease-based, via `FOR UPDATE SKIP LOCKED` |
| Idempotency storage | A separate store to maintain | The same database, one more table |
| New infrastructure to run | You stand up and operate a broker | Zero — it's already running |
| Operational surface area | Another system that pages you at 3am | The database your team already knows how to keep alive |

---

## Concurrency & crash recovery, concretely

**No two workers ever claim the same message.** `FOR UPDATE SKIP LOCKED` is the entire guarantee, and it's Postgres's own row-locking doing the work — not application-level coordination that could itself have bugs.

```mermaid
sequenceDiagram
    participant W1 as Worker (crashes)
    participant DB as durabolt_outbox
    participant W3 as Worker 3

    Note over W1: T=0 — claims message 7, lease=30s
    W1->>DB: BEGIN delivery (HTTP POST)
    Note over W1: T=1 — 🔴 worker crashes
    Note over DB: T=15 — message locked, no one can claim
    Note over DB: T=30 — lease expires, message available again
    W3->>DB: claim message 7
    W3->>DB: deliver + mark delivered
    Note over W3: ✅ delivered at-least-once, no data loss
```

A worker dying mid-delivery doesn't lose the message and doesn't need a heartbeat mechanism, a coordinator, or manual intervention. Time itself recovers it.

## The chaos test suite — proving it, not just claiming it

Documentation and TypeScript strict mode don't prove a durability library is correct — surviving an actual process kill does. The `chaos/` directory runs destructive tests against a real Postgres instance:

| Scenario | What it proves |
|---|---|
| **Kill -9 mid-delivery** | A worker is `SIGKILL`ed while an HTTP POST is in flight. The lease expires and another worker re-claims and delivers the message — zero data loss, zero silent duplication. |
| **Concurrency load** | 10–50 workers drain the outbox simultaneously under `FOR UPDATE SKIP LOCKED` contention. No deadlocks, no double-claims, every message ends up delivered or dead-lettered. |
| **Clock skew** | Negative and positive skew between app and database clocks, plus webhook signature timestamp drift. Claiming and verification behave correctly within the tolerance window. |
| **Partial network failure** | The webhook receiver drops the connection mid-POST or returns a 500. The message is rescheduled with an incremented attempt count — never lost, never falsely marked delivered. |

```bash
psql $DATABASE_URL -f chaos/setup.sql   # install schema once
npm run test:chaos                       # run the full chaos suite
```

Every "this is safe under failure" claim in this document is backed by a test in that directory, not just by test count or strict-mode TypeScript.

---

## Security design

| Concern | Mitigation |
|---|---|
| Replay attacks | The timestamp `t` is signed *inside* the HMAC payload. Anything outside the tolerance window (default 300s) is rejected outright. |
| Signature forgery | HMAC-SHA256 with a 256-bit secret — without the secret, there's no way to produce a signature that verifies. |
| Timing side-channels | Signature comparison uses `timingSafeEqual()`, never a plain `===`. |
| Weak or guessable secrets | `generateSecret()` uses `crypto.randomBytes(32)` — real cryptographic entropy. |
| Man-in-the-middle | Webhook signing authenticates the sender; it does not encrypt the transport. TLS is still mandatory in production. |

### Generating a `WEBHOOK_SECRET`

```ts
import { generateSecret } from "@rahulchoudhary05/durabolt";
const secret = generateSecret(); // => "a1b2c3d4..."
```

Or from the command line:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# or
openssl rand -hex 32
```

Treat the output exactly like a password — anyone who has it can forge webhooks that look like they came from you.

### Supply-chain safety

durabolt is built to be easy to audit and safe to install:

| Guarantee | Detail |
|---|---|
| **Zero runtime dependencies** | The core installs nothing transitive. `pg`, `express`, and `vitest` are *optional peer dependencies* — you pull in only the ones you actually use. |
| **No install scripts** | There is no `preinstall`/`install`/`postinstall`/`prepare` hook. `npm install` never executes durabolt code on your machine. |
| **Minimal published surface** | The tarball ships only `dist/` (unminified JS + `.d.ts`), `README`, `LICENSE`, and `CHANGELOG` — no tests, no source maps, no tooling, no binaries. |
| **No eval, no shell, no filesystem** | Runtime code uses only Node's `crypto` and the global `fetch`. It never calls `eval`/`new Function`, never spawns a shell, and never touches the filesystem. |
| **No ambient environment reads** | durabolt reads no environment variables on its own — *you* pass connection strings and secrets in explicitly. |
| **Published with provenance** | Releases are published from CI with [npm provenance](https://docs.npmjs.com/generating-provenance-statements) attestation, so you can verify the tarball was built from this repo's tagged source. |

> **A note on security scanners.** Automated supply-chain scanners often report generic, ecosystem-wide heuristics ("network access", "new author", "unmaintained dependency") that describe the *category* of a package or its wider dependency graph, not a defect. durabolt's own shipped code contains no `eval`, no shell access, and no install scripts — "network access" simply reflects that webhook delivery makes outbound HTTPS requests, which is the feature you install it for.

The only outbound network activity durabolt performs is the webhook HTTP `POST` you explicitly enqueue via `sendWebhook`/`deliverWebhook`. Nothing else phones home.

---

## API surface

| Import | Exports |
|---|---|
| `@rahulchoudhary05/durabolt` | `once`, `Outbox`, `runWorkflow`, `generateSecret`, `sendWebhook`, `verify`, `sign`, `buildSignatureHeader`, `parseSignatureHeader`, `deliverWebhook`, `MemoryStore`, `backoff`, `sleep`, `generateId`, `VERSION`, errors (incl. `WorkflowError`), types |
| `@rahulchoudhary05/durabolt/postgres` | `PostgresStore` |
| `@rahulchoudhary05/durabolt/express` | `idempotency`, `verifyWebhook` |
| `@rahulchoudhary05/durabolt/conformance` | `conformanceSuite` |

Bring your own database by implementing the `Store` interface (`src/types.ts`) and validate it with the conformance kit.

---

## How it compares

| Feature | **durabolt** | Temporal / Restate | pg-boss / graphile-worker | Inngest / Svix |
|---|:---:|:---:|:---:|:---:|
| Infrastructure | Your existing DB | Separate server cluster | Postgres | SaaS (data leaves infra) |
| Exactly-once idempotency | ✅ Built-in | ✅ Built-in | ❌ Must hand-roll | ❌ Not provided |
| Transactional outbox | ✅ Atomic | ✅ Via workflow | ❌ Separate enqueue | ❌ Via webhook only |
| Durable workflows (resume-on-crash) | ✅ `runWorkflow` | ✅ Core feature | ❌ Not provided | ⚠️ Step functions (SaaS) |
| Saga / compensation | ✅ `onError: "compensate"` | ✅ Built-in | ❌ Must hand-roll | ⚠️ Limited |
| Signed webhooks | ✅ Built-in | ❌ Not provided | ❌ Not provided | ✅ Via their platform |
| Multi-worker safety | ✅ `FOR UPDATE SKIP LOCKED` | ✅ SDK-managed | ✅ Depends on impl | ✅ SaaS-managed |
| Store conformance kit | ✅ Exported suite | N/A (proprietary) | ❌ | ❌ |
| Chaos test suite | ✅ Kill-9, concurrency, skew, network failure | ❌ published | ❌ | ❌ |
| Zero deps (core) | ✅ Yes | ❌ Heavy SDK | ❌ Requires client lib | ❌ SDK required |
| Adoption model | One function at a time | Full programming model | Job queue | Full platform |
| Cost | Free (OSS) | Server costs + pricing | Free (OSS) | Per-event pricing |

`pg-boss` and `graphile-worker` are the closest thing to real competition — both are Postgres-native job queues. durabolt isn't a job queue; it's idempotency, transactional atomicity, and signed delivery as separable primitives. If what you actually need is a job queue with cron scheduling, those two are a better fit than durabolt.

---

## When to reach for it — and when not to

**Use durabolt when you:**
- Handle payments, money, or billing, where a duplicate operation is a real financial problem
- Send critical emails or notifications that can't just silently fail
- Integrate with third-party APIs where a duplicate call has consequences
- Need reliable webhook delivery to customers, with proof of what was actually sent
- Run on Postgres and want to avoid adding Kafka, RabbitMQ, or SQS for this one problem

**Look elsewhere when you:**
- Need genuinely *exactly-once* delivery — durabolt is **at-least-once** by design
- Need cross-service saga orchestration with compensating rollbacks — that's Temporal's job
- Don't run on SQL and can't implement the `Store` interface against what you do run

---

## Frequently asked

**"At-least-once" — doesn't that mean I can still get duplicates?**
At the delivery layer, yes — that's the only honest guarantee a system can make without a distributed transaction across two independent systems. What durabolt actually guarantees is that the event will never be lost, and `once()` plus the `Durabolt-Id` header make handling the same event twice a no-op instead of a bug.

**Why not just use a message queue?**
A queue solves delivery, not atomicity with your database write — you still have to hand-build the outbox pattern on top of it. durabolt gives you that atomicity natively, because the "queue" is just rows in the same database as your business data.

**Is this production-ready?**
The primitives are built on production-grade Postgres patterns (`INSERT ... ON CONFLICT`, `FOR UPDATE SKIP LOCKED`, lease-based recovery), and the chaos suite exercises exactly the failure modes production traffic will hit. Run `npm run test:chaos` against your own Postgres deployment and review the production section above before relying on it for critical paths.

**Can I run this without Postgres?**
Yes, for development — `MemoryStore` is a real, fully functional implementation, just not durable or multi-process. For production you need a `Store` backed by atomic upserts and row-level locking; `PostgresStore` ships in the box, or implement the interface yourself and validate it with the conformance kit.

**What happens to a message after it dead-letters?**
It stops retrying automatically and sits in `dead` status with `last_error` recorded, so you can inspect why it failed and manually replay it — nothing is deleted or silently discarded.

---

## Performance

Numbers below are **MemoryStore** (in-process, no network) — useful for understanding the overhead of the primitives themselves, not a substitute for real database throughput:

| Test | Ops | Avg time | Throughput |
|---|---|---|---|
| Idempotency (new keys) | 1000 | 4μs | 258,639 ops/s |
| Idempotency (replay) | 1000 | 2μs | 443,066 ops/s |
| Outbox enqueue | 1000 | 5μs | 183,753 ops/s |
| Webhook sign + verify | 1000 | 12μs | 82,133 ops/s |

*Run `npx tsx benchmark/benchmark.ts` to reproduce.*

Real-world PostgresStore throughput depends on your database latency, connection pool size, and worker count — run `npm run test:chaos` against your own deployment to get numbers that mean something for your setup, rather than trusting an in-memory `Map` benchmark to answer that question.

---

## Tech stack

| Component | Technology |
|---|---|
| Runtime | Node.js 18+ |
| Language | TypeScript 5.5 |
| Build | tsup (ESM + CJS + DTS) |
| Tests | Vitest |
| Chaos testing | Vitest + `child_process.fork()` + ephemeral HTTP servers |
| Store conformance | Exported Vitest suite |
| Dev store | In-memory (`Map`) |
| Prod store | PostgreSQL via `pg` |
| Crypto | Node `crypto` module (HMAC-SHA256) |
| Framework adapters | Express 4.x / 5.x |
| CI/CD | GitHub Actions |

## Project structure

```
src/
├── index.ts              # Public API exports
├── types.ts               # Store interface & shared types
├── errors.ts              # Error classes
├── idempotency.ts         # once() implementation
├── outbox.ts              # Outbox class with background worker
├── webhooks.ts             # Sign, verify, deliver webhooks
├── retry.ts                # Exponential backoff with jitter
├── util.ts                 # Helpers
├── conformance/
│   └── index.ts            # Store Conformance Kit
├── stores/
│   ├── memory.ts            # MemoryStore
│   └── postgres.ts          # PostgresStore
└── adapters/
    └── express.ts           # idempotency() & verifyWebhook()

chaos/                        # Chaos test suite (requires real Postgres)
├── index.ts
├── setup.sql
├── worker-process.ts
├── helpers/
│   ├── postgres.ts
│   ├── worker.ts
│   └── server.ts
└── scenarios/
    ├── kill-mid-delivery.ts
    ├── concurrency-load.ts
    ├── clock-skew.ts
    └── partial-network-failure.ts

test/
├── idempotency.test.ts
├── outbox.test.ts
├── webhooks.test.ts
└── stress.test.ts

examples/
├── express-payments.ts
├── stripe-production-flow.ts
└── README.md

benchmark/
└── benchmark.ts

.github/workflows/
├── ci.yml
└── release.yml
```

## Development flow

```bash
npm install
npm run typecheck
npm run build
npm run test:watch

# Chaos tests (requires Postgres with schema installed)
psql $DATABASE_URL -f chaos/setup.sql
npm run test:chaos

npm run benchmark

npm version patch   # or minor, major
git push --follow-tags
```

---

## License

MIT © Rahul Choudhary