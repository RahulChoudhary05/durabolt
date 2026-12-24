// PostgresStore benchmark, measured through the built package.
//
//   npm run build
//   TEST_DATABASE_URL=postgres://... node benchmark/postgres.mjs [path/to/another/checkout]
//
// It creates and TRUNCATES the durabolt tables: use a throwaway database. Pass
// another checkout (with its own dist/) to measure a different version.
import http from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) throw new Error("Set TEST_DATABASE_URL to a throwaway database.");
const root = pathToFileURL(resolve(process.argv[2] ?? ".") + "/").href;
const { once, Outbox, sendWebhook, VERSION } = await import(`${root}dist/index.js`);
const { PostgresStore } = await import(`${root}dist/stores/postgres.js`);

const store = new PostgresStore({ connectionString });
await store.migrate();
let queries = 0;
const query = store.pool.query.bind(store.pool);
store.pool.query = (...args) => (queries++, query(...args));
const reset = async () => {
  await query("TRUNCATE durabolt_idempotency, durabolt_outbox");
  queries = 0;
};

const rows = [];
/** Median of several runs of `fn`, which returns a value to report. */
async function measure(name, unit, runs, fn) {
  const samples = [];
  let used = 0;
  for (let i = 0; i < runs; i++) {
    await reset();
    samples.push(await fn());
    used = queries;
  }
  samples.sort((a, b) => a - b);
  rows.push({ test: name, median: `${samples[runs >> 1].toFixed(unit === "ms" ? 2 : 0)} ${unit}`, queries: used });
}
const time = async (fn) => {
  const start = performance.now();
  await fn();
  return performance.now() - start;
};
const N = 500;
const sequential = async (fn) => {
  for (let i = 0; i < N; i++) await fn(i);
};

await sequential((i) => once(store, `warm:${i}`, async () => i));
await measure(`once(), new key (x${N})`, "ops/s", 5, async () =>
  N / ((await time(() => sequential((i) => once(store, `k${i}`, async () => i)))) / 1000));
await measure(`once(), replay (x${N})`, "ops/s", 5, async () => {
  await once(store, "k", async () => 1);
  queries = 0;
  return N / ((await time(() => sequential(() => once(store, "k", async () => 1)))) / 1000);
});
await measure("10 duplicates of one 1s call", "ms", 1, () =>
  time(() => Promise.all(Array.from({ length: 11 }, () =>
    once(store, "slow", () => new Promise((r) => setTimeout(() => r(1), 1000)))))));

const server = http.createServer((_q, res) => setTimeout(() => res.end(), 50));
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;
await measure("deliver 100 webhooks, 50 ms endpoint", "ms", 3, async () => {
  for (let i = 0; i < 100; i++) await sendWebhook(store, { url, event: "e", payload: { i } });
  const outbox = new Outbox(store);
  return time(async () => {
    for (let left = 100; left > 0; ) left -= (await outbox.processOnce()).delivered;
  });
});
await measure("emit() to handler, idle worker", "ms", 5, async () => {
  let arrived;
  const outbox = new Outbox(store).on("t", () => arrived());
  outbox.start();
  await new Promise((r) => setTimeout(r, 200));
  const latency = await time(() => new Promise((r) => ((arrived = r), void outbox.emit("t", {}))));
  await outbox.stop();
  return latency;
});

console.log(`durabolt ${VERSION} · Node ${process.version}`);
console.table(rows);
server.closeAllConnections();
server.close();
await store.close();
