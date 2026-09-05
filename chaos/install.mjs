// Dev-only helper: load the chaos-test schema (chaos/setup.sql) into Postgres.
//
//   npm run test:chaos:install
//
// Uses DATABASE_URL if set, otherwise a local default. This file is not part of
// the published package (only `dist` and docs ship), so its use of `pg` and the
// filesystem never reaches consumers.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const connectionString =
  process.env.DATABASE_URL || "postgres://postgres:postgres@localhost:5432/postgres";

const sqlPath = fileURLToPath(new URL("./setup.sql", import.meta.url));
const sql = readFileSync(sqlPath, "utf8");

const client = new pg.Client({ connectionString });

try {
  await client.connect();
  await client.query(sql);
  console.log("chaos schema installed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await client.end();
}
