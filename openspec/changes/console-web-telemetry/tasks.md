# Tasks

## 1. Shared collector configuration (preserves whatsapp-agent)

- [x] 1.1 Red test in `test/marketing-stack.test.ts`: before any refactor, capture the
      rendered whatsapp-agent `ALLOY_CONFIG` with Langfuse on and with
      `whatsappAgentLangfuse=off`, and assert both stay identical (store the expected strings
      as fixtures under `test/fixtures/`). Verify it passes on the current code (it pins
      behavior, it doesn't drive new behavior).
- [x] 1.2 Extract `observability/alloy/whatsapp-agent.alloy` into
      `observability/alloy/otlp-forward.alloy` (same pipeline, `/*LANGFUSE_TRACES*/` marker
      kept; header comment generalized to "any OTLP/HTTP service"). Replace
      `whatsappAgentAlloyConfig()` with a shared helper (e.g. `otlpForwardAlloyConfig({ langfuse })`)
      that marketing uses. Verify the 1.1 fixtures still match and `pnpm test` passes.
- [x] 1.3 Red test: the rendered config with Langfuse off binds its OTLP receiver to
      `127.0.0.1:4318` and contains no `0.0.0.0`. Verify it passes against the helper's output.

## 2. console-api collector

- [x] 2.1 Red tests in `test/console-stack.test.ts`, covering the spec's console scenarios:
      an `alloy` container, non-essential and capped at 256 MiB; the app's
      `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`; `OTEL_SERVICE_NAME=console-api`;
      `ENVIRONMENT` equal to marketing's telemetry environment; `SERVICE_VERSION` equal to the
      `consoleApi` image tag; the three `GRAFANA_CLOUD_OTLP_*` secrets on `alloy` from
      `<proj>/console-api/infra`; no `GRAFANA_CLOUD_*` on the app; task 256 CPU / 1024 MiB.
      Verify they fail.
- [x] 2.2 Red tests for `consoleAlloy=off`: no `alloy` container, no `GRAFANA_CLOUD_*`
      secret, no `OTEL_EXPORTER_OTLP_ENDPOINT` on the app. Verify they fail.
- [x] 2.3 Implement in `lib/stacks/console-stack.ts`: `consoleAlloy` context flag (default
      on), sidecar via `EcsService`'s `alloyImage`/`alloyConfig`/`alloySecrets` using the
      shared helper with Langfuse off, and OTel env only when on. Share the telemetry
      environment value with marketing-stack instead of repeating the literal. Verify 2.1 and
      2.2 pass.

## 3. laguna-web collector

- [x] 3.1 Red tests in `test/laguna-web-stack.test.ts`, covering the spec's web scenarios:
      an `alloy` container, non-essential and capped at 256 MiB; the app's
      `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`; `OTEL_SERVICE_NAME=laguna-web`;
      `OTEL_RESOURCE_ATTRIBUTES` containing `deployment.environment.name=` and
      `service.version=<lagunaWeb tag>`; `GRAFANA_CLOUD_OTLP_*` secrets on `alloy` from
      `<proj>/laguna-web/infra`; none on the app; task 256 CPU / 1024 MiB. Verify they fail.
- [x] 3.2 Red tests for `webAlloy=off` (same three absences as 2.2). Verify they fail.
- [x] 3.3 Implement in `lib/stacks/laguna-web-stack.ts`: the `webAlloy` flag, sidecar and env,
      as in 2.3. The existing `NEXT_PUBLIC_API_URL` and health check stay unchanged (the
      existing tests still pass). Verify 3.1 and 3.2 pass.

## 4. Documentation

- [x] 4.1 README: add `consoleAlloy=off` and `webAlloy=off` to the context-flag table, and
      the out-of-band secret keys for console-api and laguna-web to the secrets section.
      Verify that every flag the stacks read appears in the table (grep `tryGetContext`/`ctx(`
      against README).
- [x] 4.2 CLAUDE.md Gotchas: the `GRAFANA_CLOUD_OTLP_*` keys must exist in
      `<proj>/console-api/infra` and `<proj>/laguna-web/infra` before deploying `-console` /
      `-web` (ECS injects every referenced key at task start), with the `=off` escape hatch.
      Also note the shared `otlp-forward.alloy` for new OTLP services. Verify by reading the
      rendered section.

## 5. Integration checks

- [x] 5.1 Run `pnpm typecheck`, `pnpm test`, and the offline synth the pre-commit hook runs
      (account `123456789012`, `-c tailscaleAuthKeyArn=`), so the Guardrails aspect passes.
      Verify all three exit 0.
- [x] 5.2 Check the change against the spec: `openspec validate console-web-telemetry --strict`
      passes, and every scenario in `specs/service-telemetry/spec.md` maps to a test from
      groups 1 to 3. List any that don't.

## Manual steps for the user (not run by the agent)

- Create the keys `GRAFANA_CLOUD_OTLP_ENDPOINT`, `GRAFANA_CLOUD_OTLP_USER`,
  `GRAFANA_CLOUD_OTLP_TOKEN` in `<proj>/console-api/infra` and `<proj>/laguna-web/infra`
  (decide whether to reuse the agent's token or create one per service; see design Open Questions).
- `cdk diff -e` then `cdk deploy -e <proj>-marketing`: the only task definition change must be
  `ALLOY_CONFIG` losing its comments (one rolling deploy, same pipeline). Stop if anything else changes.
- `cdk diff -e` then `cdk deploy -e <proj>-console`, then check that `{service_name="console-api"}`
  appears in Loki and console traces in Tempo.
- `cdk diff -e` then `cdk deploy -e <proj>-web`. The sidecar idles until the frontend release.
- laguna-escondida-backend `frontend/`: add `instrumentation.ts` registering `@vercel/otel`
  (service name from env), release `cloud/v*`, bump `lagunaWeb`, deploy `-web`. Then check
  that a web page load's trace contains laguna's spans.

## Workflow follow-up

- After deploy and verification, archive the change so `specs/service-telemetry/spec.md`
  becomes `openspec/specs/service-telemetry/spec.md` (that part is committed; the change stays local).
