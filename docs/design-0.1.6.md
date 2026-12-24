# Design notes for 0.1.6

What was wrong, what the research said, and why each change was made. Every
defect below was reproduced against the published 0.1.5 build before it was
fixed, and has a regression test.

## Defects found

| # | Failure in 0.1.5 | Consequence | Fix |
|---|---|---|---|
| 1 | Express: client disconnect released the key while the handler was still running | **Timeout + retry charged twice** | Key stays reserved and heart-beaten until the handler responds |
| 2 | `once()`: a store error while saving a *successful* result released the key | **Retry charged twice** | Save is retried; the key is never released after success; `ResultPersistenceError` |
| 3 | `once()`: a `ttlMs` shorter than the operation let a duplicate start | Ran twice | A running reservation is judged by heartbeat only; TTL counts from completion |
| 4 | `once()`: a stalled holder could release or overwrite its successor's reservation | Ran again | Fencing token |
| 5 | Saga: repeating a rolled-back `runId` continued forward | **Ticket issued after refund** | Rollback is recorded; the run is terminal |
| 6 | Saga: parallel steps finishing after the failure were never undone | Leaked side-effects | Wait for running steps before compensating |
| 7 | Outbox: a slow batch outlived its lease | Duplicate deliveries | Parallel delivery; expired leases are skipped |
| 8 | Outbox: a late failure report set a delivered message back to pending | Duplicate deliveries | Updates only apply to pending messages under the current lease |
| 9 | Outbox: a throwing `onDeadLetter`, or one store error, abandoned the batch | Delays | Failures are isolated per message |
| 10 | Webhooks: redirects were followed, turning the POST into a GET | **Lost webhook marked delivered** | `redirect: "manual"`; 3xx is a failure |
| 11 | Express: non-JSON responses were replayed as `null` | Corrupt replays | Exact bytes and content headers are stored |
| 12 | Express: a key reused with a different body replayed the old response | Silent wrong answer | `422` |
| 13 | Postgres: concurrent `migrate()` calls crashed (42 of 48 in our test) | Failed deploys | Advisory lock |
| 14 | Postgres: a dropped idle connection raised an unhandled `error` event | **Process crash on DB restart** | Pool error handler |
| 15 | Postgres: the same message id twice in one transaction | `TypeError` | Read back through the same transaction |
| 16 | `MemoryStore` overwrote messages with an existing id | Tests behaved unlike production | Same semantics as Postgres |

Also fixed: `verify()` accepted an empty secret, and `backoff()` returned `NaN`
for an explicit `undefined` option.

## Decisions

**Fencing token = `created_at`.** Reservations need an identity. Reusing
`created_at`, forced to increase on every takeover, avoids a schema change, so
upgrading needs no migration. The outbox uses the lease expiry the same way.

**Standard Webhooks.** A private signature format means every receiver must
write verification code. The [Standard Webhooks spec][sw] has libraries in many
languages, and its JavaScript library alone sees about 72 million downloads a
week (December 2026). durabolt now sends those headers alongside its own, so
nothing breaks for existing receivers. The spec also says to treat 3xx as
failure, to stop on 410, and to respect `Retry-After`.

**Idempotency-Key draft.** [Revision 09][idem] (November 2026) specifies 400 for a
missing key, 409 for a request in progress, and 422 for a reused key. We wait
before answering 409, because most duplicates resolve within moments.

**`LISTEN/NOTIFY` is optional.** It gives cross-process wake-ups in milliseconds,
but it does not work through a transaction-pooling PgBouncer, notifications can
be lost, and it serialises commits. So it is off by default and polling always
continues. Within one process, waking the worker directly is free, and always on.

**`express` and `vitest` are no longer peer dependencies.** Scanners walk peer
dependencies. All dependency alerts on 0.1.5 (two critical `tinypool` CVEs, two
`@vitest/mocker` CVEs, install scripts, `eval`, shell access, obfuscated code)
came through these two, though durabolt used one only for types and the other
only in a test helper. The adapter now uses `node:http` types, and the
conformance suite takes the test framework as an argument.

**Default concurrency of 10.** Sequential delivery let one slow endpoint block
everyone and caused defect 7. Running several workers was already recommended,
so handlers already had to tolerate parallelism. `concurrency: 1` restores it.

## Considered, not done

- **Counting an attempt when claiming**, so a message that kills its worker is
  eventually dead-lettered. Worth doing, but it changes what `attempts` means.
- **Built-in SSRF blocking.** Checking a hostname before `fetch` is defeated by
  DNS rebinding; a half-measure would be misleading. The README recommends an
  egress proxy.
- **Fastify adapter, MySQL and SQLite stores.** Good candidates for next releases.

[sw]: https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md
[idem]: https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-09.html
