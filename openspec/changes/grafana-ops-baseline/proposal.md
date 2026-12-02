# Proposal

## Why

More clients are about to land on a stack run by one engineer, and today nothing
tells that engineer when it breaks: there are no alarms, no uptime checks, no record
of why a task died, and the budget alerts go to a placeholder address. Grafana Cloud
already receives laguna's and whatsapp-agent's telemetry, so it becomes the single
place to look and the single thing that pages, instead of adding CloudWatch alarms
as a second tool.

## What Changes

- Grafana Cloud gets read-only access to the AWS signals only AWS has (RDS
  instance metrics, container stdout in CloudWatch Logs) through an IAM role it
  assumes with an external ID. Opt-in by context, like the Tailscale stack.
- ECS task-stopped and deployment-failure events are recorded to a dedicated log
  group, so "why did laguna restart" is answerable for longer than ECS's ~1 hour of
  stopped-task history, and alertable from Grafana.
- laguna's Alloy sidecar also exports Postgres internals (connections, locks, slow
  queries, database sizes) using a least-privilege monitoring role.
- External uptime checks (Grafana Synthetic Monitoring) probe each public hostname
  end to end (Cloudflare tunnel, app, database).
- Alert rules, contact points and the notification policy are kept as code in the
  repo and applied by a script, routing **page** alerts to Grafana IRM (mobile app,
  overrides Do Not Disturb) and **warning** alerts to email. Thresholds tolerate a
  Fargate Spot reclaim (2-3 min blip) without paging.
- Budget and cost-anomaly notifications go to a real address supplied at deploy
  time instead of the hard-coded placeholder. **BREAKING** (deploy flow): the cost
  stack is only synthesized when that address is provided.

Not in this change: CloudWatch alarms, an on-demand Fargate base, off-region
backups, Alloy for console/laguna-web (neither app emits OTLP yet), and running
laguna with more than one replica (its event bus, SSE streams and settings cache
are process-local).

## Capabilities

### New Capabilities
- `observability/grafana-aws-access`: how Grafana Cloud reads AWS-only signals (CloudWatch metrics and logs) with a scoped, read-only, external-ID-guarded role.
- `observability/ecs-lifecycle-events`: recording ECS task stops and deployment failures in a queryable, retained log.
- `observability/database-monitoring`: exporting Postgres internals to Grafana with a least-privilege database role.
- `observability/alerting`: uptime checks, alert rules, severity-based routing (page via Grafana IRM vs warning via email) and keeping that configuration as code.
- `cost-alerting`: budget and cost-anomaly notifications reaching a real, deploy-time-supplied address.

### Modified Capabilities
<!-- None: openspec/specs/ is empty. -->

## Impact

- **Code**: new `lib/stacks/monitoring-stack.ts` (Grafana role, ECS events rule +
  log group), `bin/app.ts` (wire monitoring stack, gate cost stack on alert email),
  `lib/config` (validate the new context values), `observability/alloy/ecs-cloud.alloy`
  (postgres exporter), `lib/stacks/services-stack.ts` (monitoring DSN secret for
  Alloy), new `observability/grafana/` (alert rules, contact points, policy, checks)
  and a `scripts/grafana-*.sh` apply script, plus assertion tests.
- **Out-of-band**: a `pg_monitor` database role, a DSN key in the laguna infra
  secret, the Grafana CloudWatch data source + external ID, Grafana IRM setup on
  the phone, a Synthetic Monitoring token.
- **Cost**: ~$1-2/mo of CloudWatch API reads from Grafana; EventBridge and the
  small log group are effectively free; Grafana Cloud free tier, Pro (~$19/mo +
  usage) only if limits are exceeded.
