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
  // Source maps are intentionally NOT shipped. They embed the full original
  // TypeScript source (including JSDoc that mentions `process.env`, example
  // URLs, etc.) plus high-entropy base64 mappings — all of which inflate the
  // tarball and trip supply-chain scanners for no consumer benefit, since the
  // emitted .js is already unminified and paired with .d.ts. Flip to `true`
  // locally if you need to step into library internals while debugging.
  sourcemap: false,
  clean: true,
  treeshake: true,
  splitting: false,
  minify: false,
  // Keep optional peers external so the core stays install-light and we never
  // bundle a third party's code into our tarball. `vitest` is only referenced by
  // the `./conformance` test helper, which runs inside the consumer's own vitest
  // process — bundling it would ship the entire test framework (chai/sinon/…) in
  // the published package. Leave it external so it resolves at the consumer.
  external: ["pg", "express", "vitest"],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
