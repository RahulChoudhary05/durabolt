import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

/**
 * Load DATABASE_URL (and any other keys) for the chaos suite from an env file,
 * so `npm run test:chaos` works with no manual `export`/`$env:` step.
 *
 * Precedence: a real, already-set process.env value always wins; otherwise the
 * first file that defines the key wins, in this order:
 *   .env.chaos  →  .env.local  →  .env
 *
 * Point the chaos suite at whichever database you want by setting DATABASE_URL
 * in .env.chaos (all of these files are gitignored).
 */
function loadEnvFiles(files: string[]): void {
  for (const file of files) {
    let contents: string;
    try {
      contents = readFileSync(resolve(process.cwd(), file), "utf8");
    } catch {
      continue; // file not present — skip
    }
    for (const rawLine of contents.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      // Strip surrounding quotes if present.
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  }
}

loadEnvFiles([".env.chaos", ".env.local", ".env"]);

export default defineConfig({
  test: {
    include: ["chaos/scenarios/**/*.ts"],
    exclude: ["chaos/worker-process.ts", "chaos/helpers/**", "chaos/index.ts"],
    testTimeout: 60000,
    hookTimeout: 30000,
    pool: "forks",
    // Every scenario resets the same tables, so files must not run in parallel.
    fileParallelism: false,
    // Forwarded into the forked test workers (and, in turn, the worker child
    // processes spawned by the chaos scenarios).
    env: {
      DATABASE_URL: process.env.DATABASE_URL ?? "",
    },
  },
});
