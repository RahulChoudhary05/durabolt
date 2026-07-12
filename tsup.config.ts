import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "stores/postgres": "src/stores/postgres.ts",
    "adapters/express": "src/adapters/express.ts",
    "conformance/index": "src/conformance/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  splitting: false,
  minify: false,
  // Keep optional peers external so the core stays install-light.
  external: ["pg", "express"],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
