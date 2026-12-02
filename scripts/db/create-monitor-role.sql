-- Create the read-only monitoring role `pg_monitor_ro` that laguna's Alloy sidecar
-- (prometheus.exporter.postgres, observability/alloy/ecs-cloud-postgres.alloy)
-- connects as. Idempotent: safe to re-run (also rotates the password).
--
-- Run with: scripts/db/run-sql.sh scripts/db/create-monitor-role.sql
--
-- The password is taken from PG_MONITOR_DSN, which the db-admin task injects from
-- Secrets Manager (<projectName>/laguna/infra -> PG_MONITOR_DSN) — the SAME value
-- Alloy connects with, so the two can never drift. Never written in this file, on
-- the CLI, or in shell history. Create the key FIRST, with a URL-safe password:
--   postgres://pg_monitor_ro:<openssl rand -hex 24>@<rds-endpoint>:5432/main?sslmode=require
--
-- Least privilege: pg_monitor reads the statistics views (pg_stat_*, pg_settings,
-- database sizes) and nothing else. No table, schema-create or database-ownership
-- grant is made, so the role cannot read or change application data.

\getenv dsn PG_MONITOR_DSN

-- 1. Pull the password out of the DSN (postgres[ql]://user:PASSWORD@host...).
SELECT coalesce(substring(:'dsn' from '^postgres(?:ql)?://pg_monitor_ro:([^@]+)@'), '') AS pw \gset
SELECT (:'pw' <> '') AS has_pw \gset
\if :has_pw
\else
  -- Fail (non-zero via ON_ERROR_STOP) rather than \quit, which exits 0.
  DO $$ BEGIN RAISE EXCEPTION 'PG_MONITOR_DSN is missing or not of the form postgres://pg_monitor_ro:<pw>@host:5432/main?sslmode=require'; END $$;
\endif

-- 2. Create the login role if absent (NOSUPERUSER/NOCREATEDB/NOCREATEROLE are the
--    defaults; RDS's master can't grant SUPERUSER anyway), then (re)set the password.
SELECT 'CREATE ROLE pg_monitor_ro LOGIN'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pg_monitor_ro')\gexec
ALTER ROLE pg_monitor_ro WITH LOGIN PASSWORD :'pw' CONNECTION LIMIT 3;

-- 3. Statistics access only.
GRANT pg_monitor TO pg_monitor_ro;

-- 4. Aggregated query stats. The view only needs to exist in the database the
--    exporter connects to (`main`); it reports statements from every database on
--    the instance. RDS's default parameter group preloads the library — check:
\connect main
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
SELECT current_setting('shared_preload_libraries') AS shared_preload_libraries;

\echo '--- pg_monitor_ro configured ---'
\du pg_monitor_ro
