import { randomUUID } from "node:crypto";

/** Monotonic-ish wall clock in epoch ms. Wrapped so tests can stub if needed. */
export function now(): number {
  return Date.now();
}

/**
 * `purge()` leaves an expired reservation alone until it has been silent this
 * long, since one with a recent heartbeat belongs to an operation in progress.
 */
export const PENDING_PURGE_GRACE_MS = 60_000;

/** Generate a random id for outbox messages that omit one. */
export function generateId(): string {
  return randomUUID();
}

/** Deep-clone via JSON to snapshot payloads for the in-memory store. */
export function jsonClone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}
