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
  constructor(message: string, status?: number) {
    super(message);
    this.name = "DeliveryError";
    this.status = status;
  }
}
