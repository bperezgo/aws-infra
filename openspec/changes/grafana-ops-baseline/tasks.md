# Tasks

## 1. Config validation (lib/config)

- [x] 1.1 Write red tests for optional context `grafanaAwsAccountId` + `grafanaExternalId` (both-or-neither, 12-digit account) and `alertEmail` (valid email, rejects `alerts@example.com`); verify `pnpm test` fails on them
- [x] 1.2 Add the zod schema + loader for these keys in `lib/config` (absent = undefined, no silent default); verify the 1.1 tests pass

## 2. Cost alerting

- [x] 2.1 Write red assertion tests: the cost stack is absent from the app without `alertEmail`, and every budget/anomaly subscriber equals the supplied address when present; verify they fail
- [x] 2.2 Remove the hard-coded placeholder from `bin/app.ts` and build `CostStack` only when `alertEmail` is set (extract app assembly so tests can build it with context if needed); verify 2.1 passes and no real address exists in the repo (`grep`)

## 3. Monitoring stack: ECS lifecycle events

- [x] 3.1 Write red tests in `test/monitoring-stack.test.ts`: log group `/aws/events/<proj>/ecs-lifecycle` with 30-day retention; a rule for `ECS Task State Change` with `lastStatus=STOPPED` filtered to the cluster ARN; a rule for `ECS Deployment State Change` / `SERVICE_DEPLOYMENT_FAILED` filtered by the cluster's service-ARN prefix; both targeting the log group; verify they fail
- [x] 3.2 Create `lib/stacks/monitoring-stack.ts` with the log group and both EventBridge rules; wire it in `bin/app.ts` with `Service=monitoring` tag; verify 3.1 passes

## 4. Monitoring stack: Grafana AWS access role

- [x] 4.1 Write red tests: no role without Grafana context; with it, a role trusted only by the Grafana account with an `sts:ExternalId` condition; CloudWatch read actions present; logs read actions scoped to `/ecs/*` and the lifecycle group; no `Put*`/`Delete*`/`Create*`/`iam:*` action anywhere in its policy; verify they fail
- [x] 4.2 Add the optional role to `MonitoringStack` (output its ARN); verify 4.1 passes

## 5. Database monitoring (Alloy postgres exporter)

- [x] 5.1 Write red tests in `test/services-stack.test.ts`: the alloy container gets `PG_MONITOR_DSN` from the laguna infra secret, the app container does not, and `-c lagunaPgMonitor=off` (or `lagunaAlloy=off`) removes it; verify they fail
- [x] 5.2 Inject `PG_MONITOR_DSN` into Alloy in `services-stack.ts`, gated by `lagunaPgMonitor`; verify 5.1 passes
- [x] 5.3 Add `prometheus.exporter.postgres` (default collectors + `stat_statements`) and its scrape to `observability/alloy/ecs-cloud.alloy`, feeding the app pipeline only, enabled only when the DSN is set; verify with `docker run grafana/alloy:<tag> fmt` on the file
- [x] 5.4 Add `scripts/db/create-monitor-role.sql` (role `monitor_ro`, `GRANT pg_monitor`, `CREATE EXTENSION IF NOT EXISTS pg_stat_statements` guidance per database); verify by reading it against the spec (no table grants). Password comes from the same `PG_MONITOR_DSN`, injected into the db-admin task (red test in `test/db-admin-stack.test.ts` first)

## 6. Grafana configuration as code

- [x] 6.1 Resolve the health URLs for laguna-web, console and whatsapp-agent from their repos/stacks and write `observability/grafana/synthetic-checks.json` (4 HTTP checks, 1 location, 2 min); verify `jq` parses it
- [x] 6.2 Write `observability/grafana/alert-rules.json` with the D8 rule table, each rule with a stable UID and `severity` label; verify `jq` parses it and every rule has `page` or `warning`
- [x] 6.3 Write `observability/grafana/notification-policy.json` (root → email, `severity=page` → IRM contact point); verify `jq` parses it
- [x] 6.4 Write `scripts/grafana-alerts.sh`: validates severities before any API call, upserts contact points, policy, rules and SM checks by UID, takes `ALERT_EMAIL`/tokens at run time, header documents the IRM phone setup (D9); verify `bash -n`, `shellcheck` if available, and that a rule without severity makes the script exit non-zero before calling Grafana

## 7. Integration checks

- [x] 7.1 Run `pnpm typecheck`, `pnpm test` and the offline synth (`-c tailscaleAuthKeyArn=`, as in the pre-commit hook) so the Guardrails aspect runs; verify all green
- [x] 7.2 Update README.md / CLAUDE.md with the new context keys, the monitoring stack and the deploy order; verify the commands documented match the design's Migration Plan

## Workflow follow-up

- Manual (user): out-of-band steps and deploys from design.md Migration Plan (Grafana data sources, monitor role + DSN secret, IRM app, `cdk deploy` monitoring → services → cost, `scripts/grafana-alerts.sh`, test page).
- Archive the change after deploy is verified.
