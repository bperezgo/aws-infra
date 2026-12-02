# Design

## Context

See proposal.md (Why). Current state that shapes the approach:

- Four ECS services (laguna, laguna-web, console, whatsapp-agent), one Fargate Spot
  task each, public subnets, ingress only through per-service cloudflared tunnels.
  Every task logs stdout to `/ecs/<service>` (awslogs driver, 7-day retention).
- laguna and whatsapp-agent run a non-essential, 256 MiB-capped Alloy sidecar that
  ships OTLP and a `/metrics` scrape to Grafana Cloud. laguna exposes
  `http_server_requests_total` and `http_server_request_duration_seconds` on :9090.
  console-api and laguna-web emit no OTLP, so an Alloy sidecar there would ship
  nothing; they are covered by synthetic checks and their CloudWatch log groups.
- One shared RDS Postgres 18 `t4g.micro` (burstable CPU, ~1 GiB RAM, so roughly
  80-110 `max_connections`), storage autoscaling 20 → 50 GiB. laguna's SG already
  has 5432 ingress to it.
- Grafana Cloud does not manage AWS and CDK does not manage Grafana. The repo
  already has a pattern for this: a one-shot, idempotent script
  (`scripts/grafana-langfuse-link.sh`) that prompts for a Grafana token.

## Goals / Non-Goals

**Goals:**
- Grafana is the only console the engineer has to open; CloudWatch is a backing
  store Grafana reads, never a place alerts are defined.
- Every AWS-side piece is CDK with assertion tests; every Grafana-side piece is a
  file in the repo plus an apply script.
- Stay inside the Grafana Cloud free tier at today's volume.

**Non-Goals:**
- Dashboards beyond one database panel set and the IRM/alert views (build them by
  hand as needs show up; export to the repo later if they stabilize).
- Edge-box (restaurant POS) alerting, SLOs, error budgets, log-based alerting on
  app content.

## Decisions

### D1. Read AWS-only signals by pulling with the CloudWatch data source, not streaming
Grafana Cloud's CloudWatch data source assumes an IAM role (Grafana's AWS account
+ an external ID shown in the data source settings) and queries on demand.
- *Alternative: CloudWatch Metric Streams → Firehose → Grafana.* Near-real-time,
  but it bills per metric update plus Firehose for every metric in the namespace,
  whether alerted on or not. Overkill for ~6 RDS metrics evaluated every few minutes.
- *Alternative: CloudWatch alarms → SNS → Grafana IRM.* Rejected by the user: two
  places to define alerts.
- Cost: `GetMetricData` is ~$0.01 per 1,000 metrics requested. ~10 CloudWatch-backed
  rules evaluated every 5 min ≈ 90k requests/mo ≈ **~$1/mo**. Logs Insights queries
  bill per GB scanned; the lifecycle log group is tiny, so pennies.

### D2. One new `<proj>-monitoring` stack
Holds the Grafana access role and the ECS lifecycle rule + log group. It takes the
cluster and the RDS instance from the network and data stacks. The ECS lifecycle
pieces are always synthesized; the role only when Grafana context is set (D3).
Tagged `Service=monitoring` in `bin/app.ts`.
- *Alternative: put them in network/services.* Rejected: monitoring would roll
  with app releases, and the role is account-level, not per-service.

### D3. Configuration via validated, optional context (Tailscale pattern)
New optional context keys, validated in `lib/config` with zod:
- `grafanaAwsAccountId` (12 digits) + `grafanaExternalId` (non-empty): both or
  neither; one alone fails synth.
- `alertEmail`: valid email, not `alerts@example.com`. When absent the cost stack is
  simply not in the app (offline synth unchanged); `bin/app.ts` stops hard-coding it.
These go on the `cdk deploy` command line (`-c key=value`), never in the
committed `cdk.json` or `cdk.context.json` (public repo). The external ID is not a secret in the AWS sense, but it is
account-specific, so it stays out of the repo too.

### D4. Role permissions
- Metrics: `cloudwatch:GetMetricData`, `GetMetricStatistics`, `ListMetrics`,
  `tag:GetResources`, `ec2:DescribeRegions` (what the data source calls). These do
  not support resource-level scoping, so they are `*`. Read-only, so acceptable.
- Logs: `logs:StartQuery`, `GetQueryResults`, `StopQuery`, `GetLogEvents`,
  `FilterLogEvents`, `DescribeLogGroups` scoped to `/ecs/*` and the lifecycle log
  group (`/aws/events/<proj>/ecs-lifecycle`) (`DescribeLogGroups` needs `*`).
- No `iam:*`, no `Put*`/`Delete*`/`Create*`. Assertion tests pin the trust
  condition (`sts:ExternalId`) and assert no mutating action appears.

### D5. ECS lifecycle events: EventBridge → CloudWatch Logs
- Rule A: `source=aws.ecs`, `detail-type=ECS Task State Change`,
  `detail.lastStatus=STOPPED`, `detail.clusterArn=<cluster>`.
- Rule B: `detail-type=ECS Deployment State Change`,
  `detail.eventName=SERVICE_DEPLOYMENT_FAILED`, `resources` prefix
  `arn:...:service/<cluster>/` (deployment events carry the service ARN, not the
  cluster ARN, in a filterable field). The circuit-breaker rollback shows up as a
  FAILED event followed by a new IN_PROGRESS one; FAILED alone is the signal.
- Target: log group `/aws/events/<proj>/ecs-lifecycle` (the prefix EventBridge expects
  for log targets), 30-day retention, `DESTROY` removal (logs are not in the
  Guardrails stateful set). Write access is a native `AWS::Logs::ResourcePolicy`,
  not `targets.CloudWatchLogGroup`, which would add a Lambda custom resource per rule.
- Spot vs. crash is distinguished in the alert query by `detail.stopCode`
  (`SpotInterruption`) vs `EssentialContainerExited` / container `reason` containing
  `OutOfMemory`; the spec only requires the fields be recorded.
- Cost: EventBridge delivery of AWS service events is free; a few KB of logs/month.
- *Alternative: rely on `aws ecs describe-tasks`.* Stopped tasks vanish after ~1 h.

### D6. Postgres exporter inside laguna's existing Alloy sidecar
Add `prometheus.exporter.postgres` (built into Alloy) + a `prometheus.scrape` of it
to `observability/alloy/ecs-cloud.alloy`, feeding the **app** pipeline (never the
edge-relay one). Collectors: defaults (connections by db/state, locks, db size,
`pg_stat_database`) plus `stat_statements` without query text bound values
(`pg_stat_statements` stores normalized text with `$n` placeholders).
- DSN comes from a new `PG_MONITOR_DSN` key in `<proj>/laguna/infra`, injected only
  into the Alloy container (the app never sees it).
- Gated by `-c lagunaPgMonitor=off`, same as `lagunaAlloy=off`. When Alloy is off,
  the exporter is off with it.
- Role: `monitor_ro` with `GRANT pg_monitor` (reads stats views, not table data),
  created by a new `scripts/db/create-monitor-role.sql` via `run-sql.sh`. Its
  password is parsed out of the same `PG_MONITOR_DSN`, which the db-admin task now
  also receives (so the role and Alloy can't drift; the key must exist before the
  db-admin stack is redeployed, or every `run-sql.sh` run fails to start).
  `CREATE EXTENSION IF NOT EXISTS pg_stat_statements` in each database (RDS preloads
  the library in the default parameter group; confirm on the instance first).
- Memory: the exporter is light (one connection, scrape every 60 s), but it shares
  the 256 MiB cap with the edge-relay queues. Watch Alloy memory after deploy.
- *Alternative: a separate exporter task.* +$3/mo and another service to babysit.
- *Alternative: whatsapp-agent's Alloy.* Its SG has no 5432 path to RDS today.

### D7. Grafana config as code: JSON files + one apply script
`observability/grafana/`:
- `alert-rules.json`: one folder, rule groups by area (availability, database,
  app, lifecycle, telemetry). Every rule has `labels.severity` ∈ {`page`,`warning`}.
- `notification-policy.json`: root → email contact point; child route
  `severity=page` → IRM contact point; `group_wait 30s`, `repeat_interval 4h` for
  warnings.
- `synthetic-checks.json`: four HTTP checks (see D8).
`scripts/grafana-alerts.sh` validates (jq: every rule has a known severity, else
exit before any API call), then upserts through Grafana's provisioning API
(`/api/v1/provisioning/{alert-rules,contact-points,policies}`) by stable UIDs, and
upserts checks through the Synthetic Monitoring API. Email address and tokens are
prompted/read from env at run time (`ALERT_EMAIL`, Grafana service-account token,
SM token). Rules applied this way are marked provisioned, so UI edits are blocked;
change the file and re-run.
- *Alternative: Terraform Grafana provider.* Covers IRM and SM natively and handles
  drift better, but adds a second IaC tool and state to a solo-run CDK repo.
  Revisit if the config outgrows one script.
- *Alternative: click-ops.* Not rebuildable; fails the spec.

### D8. Synthetic checks and thresholds
- Checks (HTTP, expect 2xx, 1 probe location, every 2 min, fits the free-tier
  execution quota of 4 checks): laguna `https://api.laguna-escondida.com/api/health`,
  laguna-web origin, console origin, whatsapp-agent public host health path.
- Initial thresholds (tunable in the JSON without a spec change):

| Rule | Source | Condition | Severity |
|---|---|---|---|
| laguna API down | SM `probe_success` | failing ≥ 5 min | page |
| WhatsApp agent down | SM | failing ≥ 5 min | page |
| laguna-web / console down | SM | failing ≥ 10 min | warning |
| RDS storage critical | CloudWatch `FreeStorageSpace` | < 2 GiB, 10 min | page |
| RDS storage low | CloudWatch | < 5 GiB, 30 min | warning |
| RDS CPU credits critical | CloudWatch `CPUCreditBalance` | < 10, 10 min | page |
| RDS CPU credits low | CloudWatch | < 30, 30 min | warning |
| RDS memory low | CloudWatch `FreeableMemory` | < 100 MiB, 15 min | warning |
| DB connections saturating | pg exporter | > 80% of `max_connections`, 10 min | warning |
| laguna 5xx ratio | `http_server_requests_total` | > 5% over 10 min and > 20 req | warning |
| Non-Spot task stop | lifecycle logs | OOM or essential exit, any in 15 min | warning |
| Deployment failed | lifecycle logs | any in 15 min | warning |
| laguna telemetry missing | Mimir `up{job=...}` absent | 15 min | warning |

### D9. IRM setup is manual and documented
Install the Grafana IRM app, verify the phone, set "important" notifications to
override DND, and create one escalation chain (notify → wait 5 min → notify again)
linked to the IRM integration whose contact point the policy routes `page` to. A
short runbook section in the script's header describes these steps; IRM objects are
not in the apply script for now.

## Risks / Trade-offs

- [Single probe location gives false failures on probe-side network blips] →
  5-minute `for` window; add a second location only if false pages happen (doubles
  SM executions, may exceed the free tier).
- [Grafana Cloud itself is down or the stack is suspended → no alerts at all] →
  Accepted. Budget alerts still go through AWS. Grafana Cloud is managed with its
  own status page; a dead-man's-switch is a later addition.
- [`PG_MONITOR_DSN` key missing from the secret → laguna task fails to start,
  because ECS injects all secrets at start, even for a non-essential container] →
  Out-of-band step comes before deploy (Migration Plan); `-c lagunaPgMonitor=off`
  as the escape hatch.
- [Exporter or `stat_statements` pushes Alloy past 256 MiB → OOM, telemetry gap] →
  Alloy is non-essential; the telemetry-missing rule fires; drop `stat_statements`
  or raise the task to 2048 MiB.
- [CloudWatch metric permissions are `*`] → read-only and account-scoped; the
  account hosts only this project.
- [Provisioned rules can't be edited in the UI during an incident] → silence or
  mute timings are still available in the UI; edit the file afterwards.
- [`AWS::Logs::ResourcePolicy` is limited to 10 per account/region] → this adds one.

## Migration Plan

Out-of-band first, in order:
1. Grafana: add the CloudWatch data source (Grafana Assume Role); note Grafana's AWS
   account ID and the external ID it shows. Add a CloudWatch Logs data source
   pointing at the same role once it exists (step 4).
2. DB: add `PG_MONITOR_DSN`
   (`postgres://monitor_ro:<openssl rand -hex 24>@<rds-endpoint>:5432/main?sslmode=require`)
   to `<proj>/laguna/infra`; `cdk deploy <proj>-dbadmin`; run
   `scripts/db/run-sql.sh scripts/db/create-monitor-role.sql` (creates the role and
   `pg_stat_statements` in `main`).
3. Install the Grafana IRM app and set up the escalation chain (D9).

Deploys (manual, by the user):
4. `cdk deploy <proj>-monitoring -c grafanaAwsAccountId=… -c grafanaExternalId=…`.
   Paste the role ARN into both Grafana data sources; "Save & test".
5. `cdk deploy <proj>-services` (Alloy config + DSN secret). Verify `pg_up` = 1 in
   Grafana.
6. `cdk deploy <proj>-cost -c alertEmail=<real address>`; confirm the AWS
   subscription email if prompted.
7. `ALERT_EMAIL=… GRAFANA_URL=… scripts/grafana-alerts.sh`; trigger a test page from
   the IRM integration to confirm the phone breaks DND.

Rollback: `-c lagunaPgMonitor=off` and redeploy services; destroy the monitoring
stack (no stateful resources); delete the provisioned rules folder in Grafana.

## Open Questions

- Exact health path on the whatsapp-agent public host and whether laguna-web and
  console have an unauthenticated health route or the check should hit the origin
  root. Resolve when writing `synthetic-checks.json`.
- Free-tier SM execution and IRM user quotas at apply time; switch check frequency
  if the quota changed.
