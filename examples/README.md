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
