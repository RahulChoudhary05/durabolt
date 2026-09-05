# Changelog

All notable changes to this project are documented here. This project adheres to
[Semantic Versioning](https://semver.org/).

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
