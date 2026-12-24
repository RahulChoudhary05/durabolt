/**
 * durabolt — durable side-effects for Node.js.
 *
 * Three composable primitives on top of one pluggable {@link Store}:
 *  - {@link once}      exactly-once idempotency for risky operations
 *  - {@link Outbox}    a transactional outbox with at-least-once delivery
 *  - webhooks          signed, retried, verifiable webhook delivery
 *
 * The core (this entry) has zero runtime dependencies and ships with an
 * in-memory store. Import `durabolt/postgres` for the production store,
 * `durabolt/express` for Express/Connect middleware, and `durabolt/web` for
 * frameworks built on the standard `Request`/`Response` (Next.js, Hono, …).
 */

export { once } from "./idempotency.js";
export type { OnceOptions } from "./idempotency.js";

export { Outbox } from "./outbox.js";
export type { OutboxHandler, OutboxOptions, ProcessResult } from "./outbox.js";

export { runWorkflow } from "./workflow.js";
export type { Workflow, StepOptions, RunWorkflowOptions } from "./workflow.js";

export {
  generateSecret,
  sendWebhook,
  deliverWebhook,
  sign,
  buildSignatureHeader,
  parseSignatureHeader,
  verify,
  verifyStandardWebhook,
  SIGNATURE_HEADER,
  VERSION,
} from "./webhooks.js";
export type {
  SendWebhookInput,
  VerifyOptions,
  VerifyStandardOptions,
  HeadersLike,
  DeliverOptions,
} from "./webhooks.js";

export { MemoryStore } from "./stores/memory.js";

export { backoff, sleep } from "./retry.js";
export type { BackoffOptions } from "./retry.js";

export {
  DuraboltError,
  IdempotencyConflictError,
  SignatureVerificationError,
  NoHandlerError,
  DeliveryError,
  PermanentError,
  ResultPersistenceError,
  WorkflowError,
} from "./errors.js";

export { generateId } from "./util.js";

export type {
  Store,
  Tx,
  SqlTx,
  SqlExecutor,
  IdempotencyRecord,
  IdempotencyStatus,
  IdempotencyBeginResult,
  OutboxMessage,
  OutboxStatus,
  NewOutboxMessage,
  OutboxCounts,
  OutboxListOptions,
  PurgeResult,
} from "./types.js";
