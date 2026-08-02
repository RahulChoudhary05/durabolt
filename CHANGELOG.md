# Changelog

All notable changes to this project are documented here. This project adheres to
[Semantic Versioning](https://semver.org/).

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
