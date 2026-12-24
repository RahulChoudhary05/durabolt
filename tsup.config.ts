import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "stores/postgres": "src/stores/postgres.ts",
    "adapters/express": "src/adapters/express.ts",
    "adapters/web": "src/adapters/web.ts",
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
  // Entry points share chunks, so nothing ships twice and error classes keep one
  // identity: an error thrown by `./web` is `instanceof` the class from `.`.
  splitting: true,
  minify: false,
  // `pg` is an optional peer: resolve it from the consumer, never bundle it.
  external: ["pg"],
  outExtension({ format }) {
    return { js: format === "cjs" ? ".cjs" : ".js" };
  },
});
