# Design

## Context

See proposal.md for the motivation. Current state:

- `EcsService` (`lib/constructs/ecs-service.ts`) already supports an Alloy sidecar:
  `alloyImage` + `alloyConfig` + `alloySecrets`. The container is non-essential, capped at
  256 MiB, and its config is passed in the `ALLOY_CONFIG` env and written to a file by an
  `sh` entrypoint. Any tunnel or Alloy sidecar doubles task memory (512 -> 1024).
- laguna uses `ecs-cloud.alloy`: OTLP/gRPC on 4317, a Prometheus scrape of `:9090`, the edge
  relay on 4319 and the pg monitor. whatsapp-agent uses `whatsapp-agent.alloy`: OTLP/HTTP on
  4318, memory limiter, batch, the Grafana Cloud exporter, and a `/*LANGFUSE_TRACES*/` marker
  where `whatsappAgentAlloyConfig()` appends the Langfuse branch.
- console-api reads `OTEL_EXPORTER_OTLP_ENDPOINT`; unset means no telemetry at all. It also
  reads `OTEL_SERVICE_NAME`, `ENVIRONMENT`, `SERVICE_VERSION` and `OTEL_TRACES_SAMPLER_ARG`.
  It shares `platform/telemetry` with whatsapp-agent, so it exports OTLP/HTTP.
- laguna-web is Next 16 (`output: "standalone"`, `node server.js`) with no OTel code. It
  calls laguna server-side over Cloud Map, and laguna's otelgin accepts an incoming
  `traceparent`.
- All four services run behind cloudflared, so every task is already 0.25 vCPU / 1 GB.

## Goals / Non-Goals

**Goals:**
- console-api traces, metrics and logs in Tempo, Mimir and Loki, labelled `service.name=console-api`.
- laguna-web server-side traces in Tempo, joined to laguna's spans through `traceparent`,
  once the frontend ships its instrumentation.
- One Alloy config to maintain for every OTLP-only service.

**Non-Goals:**
- laguna-web logs in Loki (needs a structured logger in the frontend; later).
- laguna-web metrics, browser/RUM (Grafana Faro).
- A shared Alloy gateway or an EC2 daemon (revisit when the service count or CPU
  pressure justifies it; see Decision 1).
- Langfuse for console or web.

## Decisions

### 1. Per-task sidecar, not a shared gateway or a daemon

Each service gets its own Alloy sidecar on loopback, as laguna and whatsapp-agent have.

- **Cost:** $0. Fargate bills per task size, and both tasks are already at 1 GB because of
  cloudflared. A shared gateway would be a new always-on task (~$3/month on Spot, ~$9
  on-demand). The gateway only pays off past roughly six services *without* a tunnel, and
  there are none.
- **Security:** a loopback receiver is unreachable from the tasks' public ENIs. A gateway
  would need a VPC-facing listener and a security-group rule per consumer stack.
- **Failure isolation:** a sidecar fails with its own task. A single Spot gateway would stop
  telemetry from every service at once.
- **Daemon:** Fargate has no daemon scheduling. On future EC2 capacity, `awsvpc` tasks can't
  reach the host's loopback, which brings back the gateway's network model. Sidecars carry
  over unchanged, so nothing built here is wasted.

### 2. Shared `otlp-forward.alloy`

Rename or extract the body of `whatsapp-agent.alloy` into `observability/alloy/otlp-forward.alloy`
and keep the `/*LANGFUSE_TRACES*/` marker in it. whatsapp-agent keeps appending its Langfuse
branch. For console and web the marker is stripped, the same way as with `whatsappAgentLangfuse=off`.
A small helper (e.g. `otlpForwardAlloyConfig({ langfuse })` next to `whatsappAgentAlloyConfig`)
replaces the whatsapp-only function.

Alternative: copy the file per service. Rejected, because the receiver `idle_timeout`
fix from 2026-10-20 would then have to be repeated in each copy.

laguna stays on `ecs-cloud.alloy`. Its gRPC receiver, scrape and edge relay depend on loopback
and differ by design.

### 3. Credentials: per-service infra secret

The three `GRAFANA_CLOUD_OTLP_*` keys are added to each service's own `<proj>/<svc>/infra`
secret, which is already the sidecar-only secret holding `CF_TUNNEL_TOKEN`. The app
container never gets them.

Alternative: one shared `<proj>/observability/grafana` secret that all stacks read. That
means less duplication and one place to rotate, but it couples every stack to one secret,
and a missing key would break every service's next deploy at once. Rejected for now, for
consistency with laguna and whatsapp-agent. Rotation means updating 4 secrets and
redeploying (or `force-new-deployment` on) each service.

### 4. Env per service

- console-api: `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`,
  `OTEL_SERVICE_NAME=console-api`, `ENVIRONMENT=<telemetryEnv>` (same value whatsapp-agent
  uses), `SERVICE_VERSION=<consoleApi tag>`. Set only when the sidecar is on, so
  `consoleAlloy=off` really means no telemetry.
- laguna-web: `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`, `OTEL_SERVICE_NAME=laguna-web`,
  `OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=…,service.version=<lagunaWeb tag>`.
  `@vercel/otel` reads the standard OTel env.

### 5. Escape hatches

`-c consoleAlloy=off` and `-c webAlloy=off` drop the sidecar, its secrets and the OTel env
together, mirroring `lagunaAlloy` and `whatsappAgentAlloy`.

## Risks / Trade-offs

- [A missing `GRAFANA_CLOUD_OTLP_*` key stops the whole task at start, even though Alloy is
  non-essential] → Migration step 1 creates the keys first; README and CLAUDE.md gotcha;
  `=off` escape hatch.
- [0.25 vCPU shared by app + cloudflared + Alloy] → console and web are low-traffic; watch
  CPU in the ECS lifecycle and Mimir metrics; the next step is 0.5 vCPU, not a gateway.
- [App exits before Alloy flushes on shutdown] → known open follow-up for whatsapp-agent
  (app `dependsOn` alloy); same exposure, small at this traffic.
- [laguna-web sidecar idle until the frontend release] → harmless; an empty receiver costs
  nothing. Deploying infra first is safe in either order.
- [Changing whatsapp-agent's config source could alter its pipeline] → an assertion test pins
  that the rendered config for whatsapp-agent (Langfuse on and off) keeps every directive of the
  pre-extraction capture. The renderer strips `//` comments (so the shared file's header can be
  generic, and comment edits never roll a service); this one-time change of `ALLOY_CONFIG` means
  the first `-marketing` deploy after it rolls whatsapp-agent once, with the same pipeline.

## Migration Plan

Manual, in this order:

1. Out-of-band: add `GRAFANA_CLOUD_OTLP_ENDPOINT`, `GRAFANA_CLOUD_OTLP_USER`,
   `GRAFANA_CLOUD_OTLP_TOKEN` to `<proj>/console-api/infra` and `<proj>/laguna-web/infra`
   (same values as `<proj>/whatsapp-agent/infra`, or a separate access policy token per
   service if you want to revoke them separately).
2. `cdk diff -e` then `cdk deploy -e` for `<proj>-marketing`. Its diff must be limited to the
   alloy container's `ALLOY_CONFIG` losing its comments (a new task definition revision, one
   rolling deploy); if anything else changes, stop.
3. `cdk deploy -e <proj>-console`. Check that `service_name="console-api"` appears in Loki and Tempo.
4. `cdk deploy -e <proj>-web`. The sidecar idles until the frontend ships.
5. laguna-escondida-backend: frontend `instrumentation.ts` + `@vercel/otel` → `cloud/v*`
   release → bump `lagunaWeb` → deploy `-web`. Check that a web trace contains laguna's spans.

No database or DNS changes. Rollback: redeploy with `-c consoleAlloy=off` / `-c webAlloy=off`.
The secret keys can stay.

## Open Questions

- Whether to use one Grafana Cloud access-policy token per service (separate revocation,
  separate usage view) or reuse the agent's token. This only changes the values put in step 1,
  not the code.
