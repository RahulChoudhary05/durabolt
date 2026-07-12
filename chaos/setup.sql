-- Create the durabolt tables for chaos testing.
-- Run this against your Postgres database before running npm run test:chaos.
-- Usage:
--   psql $DATABASE_URL -f chaos/setup.sql
-- Or programmatically via test:chaos:install script.

CREATE TABLE IF NOT EXISTS durabolt_idempotency (
  key         TEXT PRIMARY KEY,
  status      TEXT NOT NULL,
  response    JSONB,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  expires_at  BIGINT
);

CREATE INDEX IF NOT EXISTS durabolt_idem_expires_idx
  ON durabolt_idempotency (expires_at);

CREATE TABLE IF NOT EXISTS durabolt_outbox (
  id           TEXT PRIMARY KEY,
  topic        TEXT NOT NULL,
  payload      JSONB,
  headers      JSONB NOT NULL DEFAULT '{}'::jsonb,
  status       TEXT NOT NULL DEFAULT 'pending',
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 10,
  available_at BIGINT NOT NULL,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  last_error   TEXT,
  url          TEXT,
  secret       TEXT
);

CREATE INDEX IF NOT EXISTS durabolt_outbox_ready_idx
  ON durabolt_outbox (status, available_at);
