# Proposal

## Why

Only laguna and whatsapp-agent send telemetry to Grafana Cloud. console-api is fully
OTel-instrumented (traces, metrics, logs) but has no collector to send to, and laguna-web
has no instrumentation at all. A request that starts in the console or the POS UI can't be
followed into laguna or whatsapp-agent. Their logs live only in CloudWatch, outside the
Loki and Tempo queries used for everything else, as the payment-QR incident on 2026-12-02 showed.

## What Changes

- Add a non-essential Alloy sidecar to the console-api task and the laguna-web task, the
  same per-task pattern laguna and whatsapp-agent use. The receiver is bound to loopback
  and Grafana Cloud credentials come from Secrets Manager.
- Extract the core of `whatsapp-agent.alloy` (OTLP/HTTP on `127.0.0.1:4318`, memory
  limiter, batch, Grafana Cloud exporter) into a shared `otlp-forward.alloy`, used by
  whatsapp-agent (with its Langfuse branch still appended), console-api and laguna-web.
  laguna keeps `ecs-cloud.alloy` (Prometheus scrape, edge relay, pg monitor).
- Wire the OTel env on console-api (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`,
  `ENVIRONMENT`, `SERVICE_VERSION`) and laguna-web (`OTEL_EXPORTER_OTLP_ENDPOINT`,
  `OTEL_SERVICE_NAME`, resource attributes).
- Add per-service escape hatches `-c consoleAlloy=off` / `-c webAlloy=off`, matching
  `lagunaAlloy` / `whatsappAgentAlloy`.
- **Dependency, other repo:** laguna-web gets traces only after laguna-escondida-backend
  `frontend/` adds `instrumentation.ts` with `@vercel/otel`, shipped in a `cloud/v*`
  release. Until then its sidecar receives nothing, which is harmless. Web logs stay in
  CloudWatch until a structured logger exists (out of scope).

## Capabilities

### New Capabilities
- `service-telemetry`: how each ECS service's traces, metrics and logs reach Grafana Cloud.
  That covers a per-task Alloy sidecar on loopback, credentials only on the sidecar, the
  sidecar never being essential, and an opt-out per service.

### Modified Capabilities
(none: no specs exist yet)

## Impact

- `lib/stacks/console-stack.ts`, `lib/stacks/laguna-web-stack.ts`, `lib/stacks/marketing-stack.ts`
  (config source), `observability/alloy/` (new `otlp-forward.alloy`, `whatsapp-agent.alloy`
  reduced to it or replaced), tests in `test/console-stack.test.ts`,
  `test/laguna-web-stack.test.ts`, `test/marketing-stack.test.ts`.
- Out-of-band: `GRAFANA_CLOUD_OTLP_ENDPOINT/USER/TOKEN` keys added to
  `<proj>/console-api/infra` and `<proj>/laguna-web/infra` **before** deploying. ECS
  injects every referenced key at task start, so a missing key stops the whole task.
- Cost: none expected. Both tasks already run at 0.25 vCPU / 1 GB because of their
  cloudflared sidecar, and Alloy's 256 MiB cap fits inside that. Grafana Cloud ingest grows
  by two low-traffic services.
- Other repo: laguna-escondida-backend `frontend/` (instrumentation, one dependency).
  marketing-app needs no change.
