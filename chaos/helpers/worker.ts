import { fork, type ChildProcess, execSync } from "node:child_process";
import path from "node:path";
import { query } from "./postgres.js";

const WORKER_SCRIPT = path.resolve("chaos/worker-process.ts");

export interface WorkerResult {
  delivered: boolean;
  crashed: boolean;
}

export function spawnWorker(label: string, messageId?: string): ChildProcess {
  const env = { ...process.env, CHAOS_WORKER_LABEL: label };
  if (messageId) env.CHAOS_CLAIM_ID = messageId;

  const child = fork(WORKER_SCRIPT, [], {
    env,
    execArgv: ["--import", "tsx"],
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });

  return child;
}

export async function waitForClaim(messageId: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await query(
      `SELECT * FROM durabolt_outbox WHERE id = $1`,
      [messageId],
    );
    const row = result.rows[0] as { status: string; attempts: number } | undefined;
    // Claimed = status is still 'pending' but available_at has been pushed forward
    // OR a worker has marked it 'delivered'
    if (row && (row.status !== "pending" || row.attempts > 0)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timeout waiting for worker to claim message ${messageId}`);
}

export async function waitForDelivery(messageId: string, timeoutMs = 15000): Promise<"delivered" | "dead" | "pending"> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await query(
      `SELECT status FROM durabolt_outbox WHERE id = $1`,
      [messageId],
    );
    const status = (result.rows[0] as { status: string } | undefined)?.status;
    if (status === "delivered" || status === "dead") return status;
    await new Promise((r) => setTimeout(r, 200));
  }
  return "pending";
}

export async function isClaimedByOther(messageId: string, originalAvailableAt: number): Promise<boolean> {
  const result = await query(
    `SELECT available_at, attempts FROM durabolt_outbox WHERE id = $1`,
    [messageId],
  );
  const row = result.rows[0] as { available_at: number; attempts: number } | undefined;
  if (!row) return false;
  return row.attempts > 0 || row.available_at !== originalAvailableAt;
}

export function killWorker(worker: ChildProcess, signal: "SIGTERM" | "SIGKILL" = "SIGKILL"): void {
  if (!worker.pid) return;
  try {
    if (process.platform === "win32") {
      execSync(`taskkill /F /PID ${worker.pid}`, { stdio: "ignore" });
    } else {
      process.kill(worker.pid, signal);
    }
  } catch {}
}
