/** Options controlling exponential backoff between retries. */
export interface BackoffOptions {
  /** Delay for the first retry, in ms. Default 1000. */
  baseMs?: number;
  /** Upper bound on any single delay, in ms. Default 3600_000 (1h). */
  maxMs?: number;
  /** Growth multiplier per attempt. Default 2. */
  factor?: number;
  /** Randomised jitter in [0, jitter) fraction of the delay. Default 0.2. */
  jitter?: number;
}

const DEFAULTS: Required<BackoffOptions> = {
  baseMs: 1000,
  maxMs: 3_600_000,
  factor: 2,
  jitter: 0.2,
};

/**
 * Compute the delay (ms) before retry number `attempt` (1-based).
 * Exponential growth, capped at `maxMs`, with optional +/- jitter to avoid
 * thundering-herd retries.
 */
export function backoff(attempt: number, options: BackoffOptions = {}): number {
  // Destructuring defaults, unlike a spread, also cover an explicit `undefined`.
  const {
    baseMs = DEFAULTS.baseMs,
    maxMs = DEFAULTS.maxMs,
    factor = DEFAULTS.factor,
    jitter = DEFAULTS.jitter,
  } = options;
  const raw = baseMs * Math.pow(factor, Math.max(0, attempt - 1));
  const capped = Math.min(raw, maxMs);
  if (jitter <= 0) return Math.round(capped);
  const delta = capped * jitter * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(capped + delta));
}

/** Promise-based sleep. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
