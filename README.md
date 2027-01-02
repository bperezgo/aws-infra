# AWS Infrastructure (CDK)

Personal project infrastructure on AWS using CDK TypeScript.

## Architecture

- **Compute**: ECS Fargate (Spot) — pay only when running
- **Ingress**: CloudFlare Tunnel — free SSL, routing, DDoS protection
- **Database**: RDS PostgreSQL (shared instance, multiple databases)
- **Storage**: S3 + CloudFront for static assets and video
- **Cost target**: ~$12-25/month with all services running

## Stacks

| Stack | What |
|-------|------|
| `network` | VPC, subnets, VPC endpoints, ECS cluster, service discovery |
| `data` | RDS PostgreSQL, S3 bucket, CloudFront CDN |
| `services` | All ECS services (ai-agents, laguna, living-uterus) |
| `marketing` | marketing-app WhatsApp agent (`whatsapp-agent`) |
| `console` | marketing-app ops console (`console-api`, which serves `console-web`) |
| `dbadmin` | On-demand DB admin task and the marketing migrate task |
| `monitoring` | ECS lifecycle log (task stops, failed deploys) + Grafana's read-only role |
| `cost` | Budget + cost-anomaly mail — only synthesized with `-c alertEmail=…` |

## Setup

```bash
pnpm install
pnpm cdk bootstrap   # first time only

# Set tunnel tokens
pnpm cdk deploy --all \
  -c cfTunnelAiAgents=<token> \
  -c cfTunnelLaguna=<token> \
  -c cfTunnelLivingUterus=<token>
```

## Adding a New Service

1. Add a new `EcsService` construct in `lib/stacks/services-stack.ts`
2. Add CloudFlare tunnel token context variable
3. `pnpm cdk deploy bryan-dev-services`

## Turn Services On/Off

```bash
# Off (stop paying)
./scripts/service-toggle.sh ai-agents off

# On
./scripts/service-toggle.sh ai-agents on
```

## Deploy a Service

```bash
./scripts/deploy-service.sh laguna ../laguna-escondida-backend
```

## Context flags

Every `-c key=value` the app reads. `cdk.json` sets the first three and `tiktok`; pass the rest
at deploy time (`pnpm cdk deploy -e <stack> -c key=value`). An `=off` flag removes
the thing it names together with the secrets and env that go with it.

| Context | Stack | Effect |
|---|---|---|
| `projectName`, `env`, `githubOwner` | all | from `cdk.json`, validated by `lib/config` |
| `tailscaleAuthKeyArn` | `tailscale` | include the Tailscale subnet router (needs an SSM AMI lookup) |
| `grafanaAwsAccountId` + `grafanaExternalId` | `monitoring` | create Grafana's read-only role (both or neither) |
| `alertEmail` | `cost` | include the cost stack, mailing that address |
| `lagunaDesiredCount=<n>` | `services` | task count (default 1; 0 parks it) |
| `lagunaTunnel=off` | `services` | drop laguna's cloudflared sidecar |
| `lagunaAlloy=off` | `services` | drop laguna's Alloy sidecar and the edge telemetry relay |
| `lagunaPgMonitor=off` | `services` | drop the Postgres exporter from laguna's Alloy sidecar |
| `lagunaMcp=off` | `services` | drop the customer MCP sidecar (port 8090) |
| `lagunaMarketingEvents=off` | `marketing` | stop admitting laguna to the agent's port 8080 |
| `whatsappAgentDesiredCount=<n>` | `marketing` | task count (default 1; 0 parks it) |
| `whatsappAgentTunnel=off` | `marketing` | drop the agent's cloudflared sidecar |
| `whatsappAgentAlloy=off` | `marketing` | drop the agent's Alloy sidecar and its OTLP endpoint (no telemetry) |
| `whatsappAgentLangfuse=off` | `marketing` | drop the Langfuse trace branch and its keys |
| `whatsappAgentOrders=off` | `marketing` | stop opening laguna's MCP port (8090) to the agent |
| `whatsappAgentReadiness=develop` | `marketing` | allow placeholder facts (Meta TEST number only; default `serve`) |
| `tiktok=on` | `marketing`, `console` | TikTok messages (`off` in `cdk.json` until its keys exist in both app secrets) |
| `consoleDesiredCount=<n>` | `console` | task count (default 1; 0 parks it) |
| `consoleTunnel=off` | `console` | drop cloudflared and stop trusting `CF-Connecting-IP` |
| `consoleAlloy=off` | `console` | drop console-api's Alloy sidecar, its Grafana keys and its OTLP env (no telemetry) |
| `consoleAgentApi=off` | `console` | no agent URL or ingress: replying from the console answers 503 |
| `consoleGoogle=off` | `console` | password sign-in only (no Google client id/secret needed) |
| `webDesiredCount=<n>` | `web` | task count (default 1; 0 parks it) |
| `webTunnel=off` | `web` | drop laguna-web's cloudflared sidecar |
| `webAlloy=off` | `web` | drop laguna-web's Alloy sidecar, its Grafana keys and its OTLP env (no telemetry) |

### Telemetry secrets (Alloy sidecars)

Every OTLP service's Alloy sidecar reads `GRAFANA_CLOUD_OTLP_ENDPOINT`,
`GRAFANA_CLOUD_OTLP_USER` and `GRAFANA_CLOUD_OTLP_TOKEN` from that service's own
infra secret; the app container never gets them. The keys must exist **before**
deploying: ECS injects every referenced key at task start, so a missing one stops
the whole task, even though Alloy is non-essential.

| Secret | Read by | Escape hatch |
|---|---|---|
| `<proj>/laguna/infra` | laguna's Alloy (also `PG_MONITOR_DSN`) | `lagunaAlloy=off` |
| `<proj>/whatsapp-agent/infra` | whatsapp-agent's Alloy (also the `LANGFUSE_*` keys) | `whatsappAgentAlloy=off` |
| `<proj>/console-api/infra` | console-api's Alloy | `consoleAlloy=off` |
| `<proj>/laguna-web/infra` | laguna-web's Alloy | `webAlloy=off` |

whatsapp-agent, console-api and laguna-web share one pipeline,
`observability/alloy/otlp-forward.alloy` (loopback OTLP/HTTP on 4318 → Grafana
Cloud); comments are stripped when it is rendered, so editing them rolls nothing.

## marketing-app: releases and the ops console

A `v*` tag in marketing-app pushes three images to ECR at that tag:
`whatsapp-agent`, `marketing-migrations` and `console-api`. Migrations always run
**before** a service rolls: both services refuse to boot on an older schema.

```bash
# 1. Bump image-tags.json: "whatsappAgent" (agent + migrations) and/or "consoleApi"
pnpm cdk deploy -e bryan-dev-dbadmin        # picks up the new migrations image
./scripts/db/migrate-marketing.sh           # only if the release has new migrations
pnpm cdk deploy -e bryan-dev-marketing      # roll the agent
pnpm cdk deploy -e bryan-dev-console        # roll the console
```

Always deploy with `-e`: without it CDK also deploys the stack's dependencies.

### The ops console

- **URL:** https://console.laguna-escondida.com (its own Cloudflare Tunnel to
  `localhost:8090`). The web app is built into the `console-api` image and served
  from the same origin, so there is one service, not two.
- **No sign-up.** Organizations and users are created through
  `POST /internal/provision`, which a Cloudflare WAF custom rule on
  `laguna-escondida.com` blocks from the internet (403). Provision over an SSM
  port-forward instead:

  ```bash
  ./scripts/console-provision.sh "Laguna Escondida" someone@example.com [product ...]
  ```

  Products default to `laguna-escondida`. An existing organization name adds the
  user to that organization. The script prompts for the password (min 12 chars)
  and reads the provisioning token from Secrets Manager.
- **Secrets:** `bryan-dev/console-api/app` holds `DB_PASSWORD` (the
  `marketing_console_svc` login, set by `scripts/db/bootstrap-marketing.sql`) and
  `CONSOLE_PROVISION_TOKEN`. `bryan-dev/console-api/infra` holds `CF_TUNNEL_TOKEN` and
  the three `GRAFANA_CLOUD_OTLP_*` keys for its Alloy sidecar.
  The secrets are read when a task starts: after changing one, force a new deployment.
- **Trace links** stay hidden until `CONSOLE_TRACE_URL` is set (needs the Langfuse
  project id).
- **Grafana → Langfuse:** `GRAFANA_URL=https://<stack>.grafana.net scripts/grafana-langfuse-link.sh`
  adds *Open in Langfuse* to every span in Grafana Cloud's trace view (the same
  trace id, in the project whatsapp-agent exports to). It prompts for a Grafana
  service account token (Admin), and prints the `CONSOLE_TRACE_URL` value too.


## Monitoring and alerting (Grafana)

Grafana Cloud is the one place to look and the one thing that pages — there are
no CloudWatch alarms. AWS-only signals (RDS metrics, container stdout, ECS stop
events) are read by Grafana's CloudWatch data source through a read-only role.
Pages (API / WhatsApp agent down 5+ min, RDS storage or CPU credits critical) go
to the Grafana IRM phone app; everything else is a warning email. Rules, policy
and synthetic checks live in `observability/grafana/`.

Optional deploy-time context (never put these in `cdk.json` — public repo):

| Context | Effect |
|---|---|
| `grafanaAwsAccountId` + `grafanaExternalId` | create `<proj>-grafana-read` in the monitoring stack (both or neither) |
| `alertEmail` | include the cost stack, mailing that address |
| `lagunaPgMonitor=off` | drop the Postgres exporter from laguna's Alloy sidecar |

First-time rollout, in order:

```bash
# 1. Grafana: add a CloudWatch data source with "Grafana Assume Role"; note its
#    Grafana account ID + external ID.
# 2. DB monitoring role. The key must exist BEFORE deploying dbadmin/services:
#    every secret is injected at task start, so a missing key stops the task.
#    Add PG_MONITOR_DSN to <proj>/laguna/infra:
#      postgres://monitor_ro:<openssl rand -hex 24>@<rds-endpoint>:5432/main?sslmode=require
pnpm cdk deploy -e bryan-dev-dbadmin
./scripts/db/run-sql.sh scripts/db/create-monitor-role.sql
# 3. AWS side
pnpm cdk deploy -e bryan-dev-monitoring -c grafanaAwsAccountId=<id> -c grafanaExternalId=<id>
#    → paste the GrafanaRoleArn output into the data source; Save & test.
pnpm cdk deploy -e bryan-dev-services       # Alloy gets the Postgres exporter
pnpm cdk deploy -e bryan-dev-cost -c alertEmail=<address>
# 4. Grafana IRM integration + phone app (see the header of the script), then:
GRAFANA_URL=https://<stack>.grafana.net SM_API_URL=https://synthetic-monitoring-api-<region>.grafana.net \
  ALERT_EMAIL=<address> IRM_CONTACT_POINT='<IRM contact point>' scripts/grafana-alerts.sh
```

`scripts/grafana-alerts.sh --validate` checks the files without touching Grafana.
Re-run the script after editing anything in `observability/grafana/`; it is
idempotent, and it backs up the notification policy tree before replacing it.
