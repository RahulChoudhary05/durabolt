import { once, type OnceOptions } from "./idempotency.js";
import { WorkflowError } from "./errors.js";
import type { Store } from "./types.js";

/**
 * durabolt workflows — durable, resumable multi-step operations on the database
 * you already have.
 *
 * `once()` makes a *single* side-effect exactly-once. A workflow chains *many*
 * of them into one durable unit: each `step` runs at most once per run, its
 * result is persisted, and if the process crashes half-way through, calling
 * {@link runWorkflow} again with the same `runId` **resumes from the exact step
 * that had not finished** — completed steps replay their stored results without
 * re-executing.
 *
 * It is built entirely on top of {@link once}, so it needs no new database
 * tables and works on every {@link Store} (in-memory, Postgres, or your own)
 * with zero migration.
 *
 * Two failure strategies are offered (see {@link RunWorkflowOptions.onError}):
 *  - `"resume"` (default): keep the progress made so far and rethrow, so a later
 *    re-run continues where it left off — *durable execution*.
 *  - `"compensate"`: run each completed step's `compensate` handler in reverse
 *    order (each exactly-once) to undo the partial work, then rethrow — a
 *    *saga* with automatic rollback.
 */

/** Options for a single {@link Workflow.step}. Extends {@link OnceOptions}. */
export interface StepOptions<T = unknown> extends OnceOptions {
  /**
   * Undo handler for saga rollback. When the workflow runs with
   * `onError: "compensate"` and a later step fails, the compensations of the
   * already-completed steps run in reverse order. Each compensation is itself
   * executed exactly-once (crash-safe), and receives the step's stored result.
   */
  compensate?: (result: T) => void | Promise<void>;
}

/** The handle passed to a {@link runWorkflow} body for declaring steps. */
export interface Workflow {
  /** The stable id identifying this workflow run. */
  readonly runId: string;
  /**
   * Run a named step exactly once for this run. The first execution runs `fn`
   * and persists its (JSON-serialisable) result; any later execution of the
   * same run — including after a crash — returns the stored result without
   * re-running `fn`. Step names must be unique within a run.
   */
  step<T>(name: string, fn: () => Promise<T>, options?: StepOptions<T>): Promise<T>;
}

/** Options for {@link runWorkflow}. Extends {@link OnceOptions} (applied per step). */
export interface RunWorkflowOptions extends OnceOptions {
  /**
   * What to do when the workflow body throws:
   *  - `"resume"` (default): leave completed steps persisted and rethrow, so a
   *    re-run with the same `runId` continues from the failed step.
   *  - `"compensate"`: run each completed step's `compensate` in reverse order
   *    (exactly-once), then rethrow — an all-or-nothing saga. A rolled-back run
   *    is terminal: running the same `runId` again starts no new steps, it only
   *    finishes compensations that had not succeeded yet and rejects. Use a
   *    fresh `runId` to attempt the operation again.
   */
  onError?: "resume" | "compensate";
}

interface CompletedStep {
  name: string;
  result: unknown;
  compensate?: (result: never) => void | Promise<void>;
}

/**
 * Step results are part of a workflow's durable execution state (not a
 * short-lived idempotency cache), so by default they are kept forever
 * (`ttlMs: null`) rather than expiring after 24h. Override per step or per
 * run via {@link OnceOptions.ttlMs} if you want them to age out.
 */
const STEP_DEFAULTS: OnceOptions = { ttlMs: null };

function stepKey(runId: string, name: string): string {
  return `durabolt:wf:${runId}:step:${name}`;
}

function compensateKey(runId: string, name: string): string {
  return `durabolt:wf:${runId}:compensate:${name}`;
}

/** Records that a run started rolling back, and why. */
function rollbackKey(runId: string): string {
  return `durabolt:wf:${runId}:rollback`;
}

/**
 * Run a durable, resumable workflow identified by `runId`.
 *
 * @example Durable execution (resume on retry)
 * ```ts
 * const orderId = await runWorkflow(store, `order:${reqId}`, async (wf) => {
 *   const order  = await wf.step("create-order", () => db.createOrder(cart));
 *   const charge = await wf.step("charge",       () => stripe.charge(order.total));
 *   await wf.step("confirm-email", () => email.sendReceipt(order, charge));
 *   return order.id;
 * });
 * // If the process dies after "charge", re-running resumes at "confirm-email":
 * // "create-order" and "charge" replay their stored results — no double charge.
 * ```
 *
 * @example Saga (automatic rollback)
 * ```ts
 * await runWorkflow(store, `booking:${reqId}`, async (wf) => {
 *   const seat  = await wf.step("hold-seat",  () => seats.hold(flight), {
 *     compensate: (s) => seats.release(s.id),
 *   });
 *   const charge = await wf.step("charge", () => stripe.charge(price), {
 *     compensate: (c) => stripe.refund(c.id),
 *   });
 *   await wf.step("ticket", () => tickets.issue(seat, charge)); // if this throws…
 * }, { onError: "compensate" });
 * // …the seat is released and the charge refunded, in reverse order.
 * ```
 *
 * @param store  any durabolt {@link Store}.
 * @param runId  stable id for this run — the unit of idempotency & resumption.
 * @param body   declares the steps via the {@link Workflow} handle.
 * @param options see {@link RunWorkflowOptions}.
 * @returns whatever the body resolves to (not itself persisted; derive it from
 *          step results so it is stable across re-runs).
 */
export async function runWorkflow<T>(
  store: Store,
  runId: string,
  body: (wf: Workflow) => Promise<T>,
  options: RunWorkflowOptions = {},
): Promise<T> {
  const { onError = "resume", ...workflowOnce } = options;
  const completed: CompletedStep[] = [];
  const seen = new Set<string>();
  const running = new Set<Promise<unknown>>();

  // A run that began rolling back must never move forward again: its earlier
  // steps have been (or are being) undone.
  const rollback =
    onError === "compensate" ? await store.idempotencyGet(rollbackKey(runId)) : null;
  const rolledBack = rollback
    ? new WorkflowError(
        `Workflow "${runId}" was rolled back and cannot continue; use a new runId. ` +
          `Original failure: ${(rollback.response as { reason?: string } | null)?.reason ?? "unknown"}`,
      )
    : null;

  const wf: Workflow = {
    runId,
    async step<S>(name: string, fn: () => Promise<S>, stepOptions: StepOptions<S> = {}): Promise<S> {
      if (!name) {
        throw new WorkflowError(`Workflow "${runId}" has a step with an empty name.`);
      }
      if (seen.has(name)) {
        throw new WorkflowError(
          `Duplicate step name "${name}" in workflow "${runId}". Step names must be unique within a run.`,
        );
      }
      seen.add(name);

      const { compensate, ...stepOnce } = stepOptions;
      const onceOptions: OnceOptions = { ...STEP_DEFAULTS, ...workflowOnce, ...stepOnce };

      const record = (result: S) => {
        completed.push({ name, result, compensate: compensate as CompletedStep["compensate"] });
        return result;
      };

      if (rolledBack) {
        const stored = await store.idempotencyGet(stepKey(runId, name));
        if (stored?.status !== "completed") throw rolledBack;
        return record(stored.response as S);
      }

      const execution = once(store, stepKey(runId, name), fn, onceOptions).then(record);
      running.add(execution);
      try {
        return await execution;
      } finally {
        running.delete(execution);
      }
    },
  };

  try {
    const result = await body(wf);
    if (!rolledBack) return result;
  } catch (error) {
    if (onError === "compensate") {
      // Steps started in parallel may still be running; they need undoing too.
      while (running.size > 0) await Promise.allSettled(running);
      const reason = error instanceof Error ? error.message : String(error);
      await once(store, rollbackKey(runId), async () => ({ reason }), STEP_DEFAULTS);
      await runCompensations(store, runId, completed, error);
    }
    throw error;
  }
  // Every step had completed, yet the run is marked as rolled back.
  await runCompensations(store, runId, completed, rolledBack);
  throw rolledBack;
}

/**
 * Run the compensations of completed steps in reverse order, each exactly-once.
 * If every compensation succeeds, this returns normally and the caller rethrows
 * the original error. If any compensation throws, a {@link WorkflowError} is
 * thrown instead, carrying the original error as its `cause` and the individual
 * failures in `compensationErrors`.
 */
async function runCompensations(
  store: Store,
  runId: string,
  completed: CompletedStep[],
  originalError: unknown,
): Promise<void> {
  const compensationErrors: Array<{ step: string; error: unknown }> = [];

  for (let i = completed.length - 1; i >= 0; i--) {
    const step = completed[i];
    if (!step || !step.compensate) continue;
    const compensate = step.compensate;
    try {
      await once(
        store,
        compensateKey(runId, step.name),
        async () => {
          await compensate(step.result as never);
          return true;
        },
        STEP_DEFAULTS,
      );
    } catch (error) {
      compensationErrors.push({ step: step.name, error });
    }
  }

  if (compensationErrors.length > 0) {
    throw new WorkflowError(
      `Workflow "${runId}" failed and ${compensationErrors.length} compensation(s) ` +
        `also failed; the system may be in an inconsistent state.`,
      { cause: originalError, compensationErrors },
    );
  }
}
