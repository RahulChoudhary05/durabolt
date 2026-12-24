# Security Policy

## Reporting a Vulnerability

Durabolt handles idempotency, payments, and webhook signing — security is critical.

If you discover a security vulnerability, **do not open a public issue**.

Instead, email: rahulchoudhary.sk@gmail.com

You should receive a response within 48 hours. If not, follow up.

## What to include

- Description of the vulnerability
- Steps to reproduce
- Affected versions
- Potential impact

## Scope

- The `@rahulchoudhary05/durabolt` npm package
- The `src/` source code
- Webhook signature verification (`verify`, `verifyStandardWebhook`, `verifyWebhook`, `verifyWebhookRequest`)
- HTTP idempotency adapters (`idempotency`, `withIdempotency`)
- Store implementations (`MemoryStore`, `PostgresStore`)

## Out of scope

- Applications using durabolt (report to those projects)
- Third-party dependencies (report to their maintainers)

## Disclosure Policy

We follow coordinated disclosure:

1. Reporter notifies us privately
2. We verify and develop a fix
3. We release a patched version (patch bump)
4. We publish a security advisory on GitHub
5. Reporter may disclose publicly after the advisory

## Supported Versions

| Version | Supported |
|---------|-----------|
| 0.x     | ✅ Yes    |


## Your responsibilities

- **Set `scope` on multi-user APIs** so idempotency keys are separated by user.
- **Isolate webhook egress** if customers choose the URLs (SSRF): use a proxy via
  `fetchImpl`, or a network without access to internal services.
- **Protect the outbox table**: it holds webhook payloads and signing secrets.

## Security guarantees

- HMAC-SHA256 signatures with constant-time comparison (`timingSafeEqual`)
- Timestamp-based replay protection with configurable tolerance
- 256-bit cryptographically secure secrets via `crypto.randomBytes`
- Empty or missing secrets are rejected instead of verifying forgeable signatures
- Webhook redirects are never followed
- No runtime dependencies (smaller attack surface)
- TypeScript strict mode enabled across all source
