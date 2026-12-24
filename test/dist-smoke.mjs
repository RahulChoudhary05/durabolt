// Checks the built package on any supported Node version, without a test runner:
// both module formats load, share one identity per class, and work end to end.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { MemoryStore, once, Outbox, SignatureVerificationError, VERSION } from "@rahulchoudhary05/durabolt";
import { PostgresStore } from "@rahulchoudhary05/durabolt/postgres";
import { idempotency } from "@rahulchoudhary05/durabolt/express";
import { verifyWebhookRequest, withIdempotency } from "@rahulchoudhary05/durabolt/web";
import { conformanceSuite } from "@rahulchoudhary05/durabolt/conformance";

const require = createRequire(import.meta.url);
assert.equal(VERSION, require("@rahulchoudhary05/durabolt/package.json").version);
for (const fn of [PostgresStore, idempotency, conformanceSuite]) assert.equal(typeof fn, "function");

const entries = ["", "/postgres", "/express", "/web", "/conformance"];
const cjs = entries.map((entry) => require(`@rahulchoudhary05/durabolt${entry}`));

for (const [core, web] of [[{ MemoryStore, once, Outbox, SignatureVerificationError }, { verifyWebhookRequest, withIdempotency }], [cjs[0], cjs[3]]]) {
  const store = new core.MemoryStore();
  let calls = 0;
  const run = () => core.once(store, "k", async () => ++calls);
  assert.deepEqual([await run(), await run()], [1, 1]);

  const outbox = new core.Outbox(store).on("t", () => {});
  await outbox.emit("t", {});
  assert.equal((await outbox.processOnce()).delivered, 1);

  const POST = web.withIdempotency(store, () => new Response(String(++calls)));
  const request = () => new Request("http://x.test/", { method: "POST", headers: { "idempotency-key": "k" } });
  assert.equal(await (await POST(request())).text(), await (await POST(request())).text());

  await assert.rejects(
    web.verifyWebhookRequest(new Request("http://x.test/", { method: "POST", body: "x" }), { secret: "s" }),
    core.SignatureVerificationError,
  );
}
console.log(`dist OK: durabolt ${VERSION} on Node ${process.version}`);
