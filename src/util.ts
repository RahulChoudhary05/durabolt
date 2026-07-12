import { randomUUID } from "node:crypto";

/** Monotonic-ish wall clock in epoch ms. Wrapped so tests can stub if needed. */
export function now(): number {
  return Date.now();
}

/** Generate a random id for outbox messages that omit one. */
export function generateId(): string {
  return randomUUID();
}

/** Deep-clone via JSON to snapshot payloads for the in-memory store. */
export function jsonClone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}
