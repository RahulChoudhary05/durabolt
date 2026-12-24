/** Base class for every error durabolt throws, for easy `instanceof` checks. */
export class DuraboltError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "DuraboltError";
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when a concurrent duplicate request holds the same idempotency key and
 * does not resolve within the configured wait window.
 */
export class IdempotencyConflictError extends DuraboltError {
  readonly key: string;
  constructor(key: string) {
    super(
      `Idempotency key "${key}" is still being processed by a concurrent request ` +
        `and did not resolve within the wait window.`,
    );
    this.name = "IdempotencyConflictError";
    this.key = key;
  }
}

/** Thrown when a webhook signature fails verification. */
export class SignatureVerificationError extends DuraboltError {
  constructor(message = "Webhook signature verification failed.") {
    super(message);
    this.name = "SignatureVerificationError";
  }
}

/** Thrown when an outbox message has no registered handler for its topic. */
export class NoHandlerError extends DuraboltError {
  readonly topic: string;
  constructor(topic: string) {
    super(`No handler registered for outbox topic "${topic}".`);
    this.name = "NoHandlerError";
    this.topic = topic;
  }
}

/** Thrown for HTTP webhook deliveries that return a non-2xx response. */
export class DeliveryError extends DuraboltError {
  readonly status?: number;
  /** Delay the receiver asked for via `Retry-After`, in ms. */
  readonly retryAfterMs?: number;
  constructor(message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = "DeliveryError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Throw this from an {@link Outbox} handler when retrying cannot help (invalid
 * payload, deleted account, …). The message is dead-lettered immediately
 * instead of using up its remaining attempts.
 */
export class PermanentError extends DuraboltError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PermanentError";
  }
}

/**
 * Thrown by {@link once} when the operation **succeeded** but its result could
 * not be saved (database down, or a result that is not JSON-serialisable). The
 * side-effect has happened: do not blindly run it again. The value is available
 * on {@link result}, and the underlying failure on `cause`.
 */
export class ResultPersistenceError extends DuraboltError {
  readonly key: string;
  readonly result: unknown;
  constructor(key: string, result: unknown, cause: unknown) {
    super(
      `The operation for idempotency key "${key}" succeeded, but its result could not be saved. ` +
        `Do not retry it blindly: the side-effect has already happened.`,
      { cause },
    );
    this.name = "ResultPersistenceError";
    this.key = key;
    this.result = result;
  }
}

/**
 * Thrown by a workflow (see {@link runWorkflow}) for orchestration problems —
 * an invalid or duplicate step name, or a rollback in which one or more
 * compensations themselves failed. When compensation failed, {@link cause}
 * holds the original error that triggered the rollback and
 * {@link compensationErrors} lists the steps whose compensation threw.
 */
export class WorkflowError extends DuraboltError {
  /** Per-step compensation failures, when a saga rollback did not fully succeed. */
  readonly compensationErrors?: ReadonlyArray<{ step: string; error: unknown }>;
  constructor(
    message: string,
    options?: { cause?: unknown; compensationErrors?: ReadonlyArray<{ step: string; error: unknown }> },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "WorkflowError";
    if (options?.compensationErrors) this.compensationErrors = options.compensationErrors;
  }
}
