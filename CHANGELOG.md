# Changelog

All notable changes to this project are documented here. This project adheres to
[Semantic Versioning](https://semver.org/).

## [0.1.6] - 2026-12-24

Fixes several ways a side-effect could run twice or get lost, makes delivery much
faster, and adds support for Next.js, Hono and Standard Webhooks. **No database
migration is needed.** Background and measurements: `docs/design-0.1.6.md`.

### Fixed

- **Express: a client that timed out and retried could trigger the work twice.**
  A disconnect released the key while the handler was still running.
- **`once()`: a database error while saving a successful result released the key**,
  so a retry repeated the operation. Saving is now retried, and otherwise
  reported as `ResultPersistenceError`.
- **Webhooks: redirects were followed and counted as delivered.** 3xx is now a
  failure and is retried.
- **Sagas: repeating a rolled-back run could continue it** after its steps had been
  undone. Parallel steps that finish after the failure are now undone too.
- `once()`: a `ttlMs` shorter than the operation no longer lets a duplicate start,
  and a stalled holder can no longer disturb the one that replaced it.
- Express: non-JSON responses were replayed as `null`. Status, body bytes and
  content headers are now replayed exactly.
- Outbox: slow batches outlived their lease and were delivered again; a late
  failure could revive a delivered message; a throwing `onDeadLetter` hook
  abandoned the rest of the batch.
- Postgres: concurrent `migrate()` calls no longer crash; a dropped idle connection
  no longer crashes the process; a repeated message id inside one transaction no
  longer throws; messages are claimed oldest-first.
- `MemoryStore` no longer overwrites a message that has the same id.
- `verify()` rejects an empty secret. `backoff()` accepts explicit `undefined`s.
- Types: `store.transaction()` on `PostgresStore` exposes `tx.query`, and
  CommonJS and `moduleResolution: node` projects resolve every entry point.

### Added

- **`@rahulchoudhary05/durabolt/web`**: `withIdempotency()` and
  `verifyWebhookRequest()` for Next.js, Hono, Bun, SvelteKit, Remix and other
  frameworks using the standard `Request` and `Response`.
- **[Standard Webhooks](https://www.standardwebhooks.com)**: outgoing webhooks can be
  verified with any Standard Webhooks library, and `verifyStandardWebhook()`
  verifies incoming ones. `generateSecret("standard")` creates `whsec_` secrets.
- **Dead-letter replay**: `outbox.deadLetters()` and `outbox.redrive()`.
- **Instant delivery**: workers react to messages from their own process at once,
  and to other processes with `new PostgresStore({ notify: true })`.
- `emitWithin()` accepts your own open `pg` client.
- Outbox: `concurrency` option, `PermanentError`, `wake()`, `Retry-After` support,
  and immediate dead-lettering on `410 Gone`.
- HTTP idempotency: body fingerprint (`422` on mismatch), `required`, `onError`.
- Secret rotation: `verify()` and friends accept an array of secrets.

### Changed

- **Outbox workers deliver up to 10 messages in parallel** (was 1). Set
  `concurrency: 1` for the previous behaviour.
- **HTTP idempotency answers `422` when a key is reused with a different body.** Set
  `fingerprint: false` for the previous behaviour.
- The Express middleware heartbeats, so a crashed request's key is freed after 30
  seconds by default instead of 24 hours.
- **`express` and `vitest` are no longer peer dependencies**, which removes every
  dependency alert scanners reported for 0.1.5. `conformanceSuite()` now takes your
  test framework as `runner`: add `runner: vitest` to existing calls.
- `once()` uses one query to reserve or replay (was two or three), and duplicates in
  one process no longer poll the database.
- Development tooling updated: 0 known vulnerabilities (was 16). It needs Node 22.12+;
  the package itself still supports Node 18+.

### Upgrade note

During a rolling deploy, a 0.1.5 instance that replays an HTTP response stored by
0.1.6 sends its body as a JSON string. 0.1.6 replays 0.1.5 responses correctly.

## [0.1.5] - 2026-09-05

Headline feature: **durable, resumable workflows** — plus supply-chain hardening
and packaging hygiene. The runtime remains zero-dependency, and all existing
APIs keep their exact signatures and semantics (purely additive).

### Added

- **`runWorkflow()` — durable, resumable multi-step workflows (sagas).** Chain
  several side-effects into one durable unit: each `wf.step(name, fn)` runs
  exactly-once and persists its result, so if the process crashes mid-workflow,
  re-running with the same `runId` **resumes from the step that didn't finish**
  instead of repeating completed work (no double charges). Opt into saga
  semantics with `onError: "compensate"` to automatically roll back completed
  steps in reverse order (each compensation exactly-once) when a later step
  fails. It is built entirely on top of `once()`, so it requires **no new
  database tables and no migration** and works on every `Store` (in-memory,
  Postgres, or your own). New exports: `runWorkflow`, `WorkflowError`, and the
  `Workflow`, `StepOptions`, and `RunWorkflowOptions` types.
- `VERSION` is now exported from the package entry point, so consumers can read
  the running durabolt version programmatically.
- `publishConfig` pins `access: public` and `provenance: true`, so npm
  provenance attestation is produced on every publish (including manual ones),
  not only via the tagged CI release.
- **Security & supply chain** section in the README documenting the zero-runtime-
  dependency guarantee, no install/postinstall scripts, published-file allowlist,
  and constant-time signature verification.

### Changed

- **Source maps are no longer published.** The `.map` files embedded the full
  original TypeScript source (including JSDoc that referenced `process.env` and
  example URLs) plus high-entropy base64 mappings. Dropping them roughly halves
  the tarball and removes the "high entropy strings", "minified code", "URL
  strings", and "environment variable access" signals that scanners raised
  against the maps rather than against runtime code. The emitted `.js` is still
  unminified and paired with full `.d.ts` declarations.
- **`package.json` no longer contains an inline `require()`/`fs` script.** The
  chaos-test schema installer moved from a one-liner `node -e "…require('pg')…
  require('fs')…"` in `scripts` to a dedicated dev-only file (`chaos/install.mjs`,
  not published). This removes the "dynamic require" and "filesystem access"
  strings from the shipped manifest, and fixes a latent bug in the old one-liner
  (it destructured a non-existent `pg` export).
- Outbound webhook deliveries now send a version-accurate `user-agent`
  (`durabolt/0.1.5`) instead of a hardcoded `durabolt/0.1`.

## [0.1.3] - 2026-07-31

### Fixed

- **Published package no longer bundles the test framework.** `vitest` is now
  marked external in the build, so `durabolt/conformance` ships as a tiny
  wrapper instead of embedding all of vitest/chai/sinon (~4 MB) into the
  tarball. This removes the third-party URL strings and code-anomaly the bundle
  was flagged for, and cuts the published package size dramatically. `vitest` is
  declared as an optional peer dependency — it is only needed if you use the
  `conformance` suite, and it resolves from your own dev dependencies.

### Changed

- No API changes. Installing `@rahulchoudhary05/durabolt` still pulls in zero
  runtime dependencies.

## [0.1.2] - 2026-07-18

### Changed

- Version bump for npm publish sync.

## [0.1.0] - 2026-07-12

### Added

- `once()` — exactly-once idempotency with concurrent-duplicate coalescing,
  retry-on-failure, and configurable TTL.
- `Outbox` — transactional outbox with at-least-once delivery, background worker
  and `processOnce()` for serverless/cron, exponential backoff, lease-based
  crash-safe claiming, and a dead-letter state.
- Webhooks — `sendWebhook` (durable enqueue), signed HTTP delivery, and `verify`
  for inbound signature checking (HMAC-SHA256, constant-time, replay-tolerant).
- `generateSecret()` — cryptographically secure 256-bit hex secret generator.
- `MemoryStore` — zero-dependency in-process store for tests/dev.
- `PostgresStore` (`@rahulchoudhary05/durabolt/postgres`) — production store using
  `INSERT ... ON CONFLICT` and `FOR UPDATE SKIP LOCKED`.
- Express adapter (`@rahulchoudhary05/durabolt/express`) — `idempotency` and `verifyWebhook`
  middleware.
- Dual ESM + CJS build with full TypeScript type declarations.
