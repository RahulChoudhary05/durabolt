import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["chaos/**/*.ts"],
    exclude: ["chaos/worker-process.ts", "chaos/helpers/**"],
    testTimeout: 60000,
    hookTimeout: 30000,
    pool: "forks",
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
  },
});
