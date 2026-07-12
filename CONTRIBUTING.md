# Contributing to Durabolt

## Code of Conduct

Be respectful. We're all here to build something useful.

## How to contribute

### 1. Reporting bugs

Open a GitHub issue with:
- Durabolt version
- Node.js version
- Database (MemoryStore or PostgresStore)
- Minimal reproduction code
- Expected vs actual behavior

### 2. Suggesting enhancements

Open a GitHub issue with:
- What you want to achieve
- Why existing API doesn't cover it
- Proposed API sketch (optional)

### 3. Pull requests

1. Fork the repo
2. Create a branch: `git checkout -b fix/your-fix`
3. Make changes
4. Run `npm run typecheck && npm run build && npm test` — all must pass
5. Write tests for new behavior
6. Push and open a PR

## Development setup

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Running the demo

```bash
npm run build && npx tsx examples/express-payments.ts
```

## Project structure

```
src/
├── index.ts          # Public API exports
├── types.ts          # Store interface
├── idempotency.ts    # once() implementation
├── outbox.ts         # Outbox class
├── webhooks.ts       # Sign, verify, deliver
├── retry.ts          # Backoff + sleep
├── errors.ts         # Error classes
├── util.ts           # Helpers
├── stores/           # MemoryStore, PostgresStore
└── adapters/         # Express middleware
```

## Before submitting

- [ ] `npm run typecheck` passes
- [ ] `npm run build` passes
- [ ] `npm test` passes (all tests)
- [ ] New code includes tests
- [ ] Public API changes are documented in README
- [ ] CHANGELOG.md updated under "Unreleased"

## Questions?

Open a GitHub Discussion.
