# Examples

## express-payments.ts

An end-to-end demo that uses the in-memory store, so it runs with **no external
services**:

```bash
npm install
npm run build
npm run example:express
# or directly:
npx tsx examples/express-payments.ts
```

It demonstrates, in a single process:

1. An **idempotent** `POST /charge` endpoint — the same `Idempotency-Key` is
   sent twice, but the fake payment gateway is called only **once** and the
   second response is a replay.
2. A **transactional outbox** emitting `payment.succeeded`, drained by a
   background `Outbox` worker.
3. A **signed webhook** delivered to an in-process `/receiver` endpoint that
   verifies the signature before accepting it.

Expected output includes `gateway was called 1 time(s) total (expected: 1)` and
a verified webhook log line.

## web-standard.ts

`withIdempotency()` and `verifyWebhookRequest()` with the standard `Request` and
`Response`, as used by Next.js, Hono, Bun and others. No server needed:

```bash
npx tsx examples/web-standard.ts
```

## stripe-production-flow.ts

A payment endpoint with monitoring, a health check and graceful shutdown:

```bash
npm run example:production
```

## workflow-checkout.ts

A durable-workflow demo (also in-memory, **no external services**) showing the
`runWorkflow()` feature added in 0.1.5:

```bash
npm run example:workflow
# or directly:
npx tsx examples/workflow-checkout.ts
```

It demonstrates:

1. **Resume after a crash** — a checkout "crashes" right after charging the
   card; re-running the same workflow resumes at the next step and the gateway
   is charged only **once** (`gateway charged 1 time(s) total`).
2. **Saga rollback** — a booking whose ticketing step fails, so the payment is
   refunded and the seat hold released automatically, in reverse order.
