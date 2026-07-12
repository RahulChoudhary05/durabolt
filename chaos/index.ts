/**
 * Chaos test suite for durabolt.
 *
 * Requires DATABASE_URL to point to a real Postgres instance.
 * Each scenario creates its own tables/data and cleans up after itself.
 *
 * Run: npm run test:chaos
 * Or:  DATABASE_URL=postgres://... npx vitest run chaos/
 */

import "./scenarios/kill-mid-delivery.ts";
import "./scenarios/concurrency-load.ts";
import "./scenarios/clock-skew.ts";
import "./scenarios/partial-network-failure.ts";
