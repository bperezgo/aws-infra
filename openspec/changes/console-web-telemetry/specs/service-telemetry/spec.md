# Spec Delta

## Purpose

Defines how each ECS service's traces, metrics and logs leave its task for Grafana Cloud.
The path must be safe (credentials never reach the app, nothing is exposed on the network),
must never take a service down, and must be switchable per service.

## ADDED Requirements

### Requirement: OTLP services run a telemetry collector in their own task
The console-api, laguna-web and whatsapp-agent tasks SHALL each run a telemetry collector
container alongside the app, which forwards the app's OTLP traces, metrics and logs to
Grafana Cloud.

#### Scenario: console-api task has a collector
- **WHEN** the console stack is synthesized with default context
- **THEN** the console-api task definition contains an `alloy` container next to the app and cloudflared

#### Scenario: laguna-web task has a collector
- **WHEN** the laguna-web stack is synthesized with default context
- **THEN** the laguna-web task definition contains an `alloy` container next to the app and cloudflared

### Requirement: The collector can never take its service down
The collector container MUST be non-essential and memory-capped, so that its failure or
growth never stops or starves the app in the same task.

#### Scenario: Collector is non-essential and capped
- **WHEN** any task with a collector is synthesized
- **THEN** the `alloy` container has `essential: false` and a hard memory limit of 256 MiB

### Requirement: The collector receives only over loopback
The collector's OTLP receiver MUST bind to `127.0.0.1` and accept OTLP/HTTP on port 4318.
The app MUST be pointed at that loopback address, so no telemetry port is reachable
from the task's network interface.

#### Scenario: App exports to the loopback collector
- **WHEN** the console-api or laguna-web stack is synthesized with the collector on
- **THEN** the app container's `OTEL_EXPORTER_OTLP_ENDPOINT` is `http://127.0.0.1:4318`

#### Scenario: Receiver is bound to loopback
- **WHEN** the collector configuration of console-api or laguna-web is rendered
- **THEN** its OTLP receiver endpoint is `127.0.0.1:4318` and it declares no receiver on `0.0.0.0`

### Requirement: Grafana Cloud credentials stay on the collector
The Grafana Cloud endpoint, user and token MUST be injected only into the collector
container, from the service's own infra secret. The app container MUST NOT receive them.

#### Scenario: Credentials come from the service's infra secret
- **WHEN** the console-api task is synthesized
- **THEN** the `alloy` container gets `GRAFANA_CLOUD_OTLP_ENDPOINT`, `GRAFANA_CLOUD_OTLP_USER` and `GRAFANA_CLOUD_OTLP_TOKEN` from `<proj>/console-api/infra`

#### Scenario: App holds no telemetry credentials
- **WHEN** the console-api or laguna-web task is synthesized
- **THEN** the app container has no environment variable or secret whose name starts with `GRAFANA_CLOUD_`

### Requirement: Telemetry identifies its service, environment and version
Each service's telemetry SHALL carry a distinct `service.name` (`console-api`,
`laguna-web`), the deployment environment, and the deployed image tag as its version.

#### Scenario: console-api identity
- **WHEN** the console stack is synthesized with the collector on
- **THEN** the app gets `OTEL_SERVICE_NAME=console-api`, `ENVIRONMENT` equal to whatsapp-agent's environment value, and `SERVICE_VERSION` equal to the `consoleApi` image tag

#### Scenario: laguna-web identity
- **WHEN** the laguna-web stack is synthesized with the collector on
- **THEN** the app gets `OTEL_SERVICE_NAME=laguna-web` and `OTEL_RESOURCE_ATTRIBUTES` carrying `deployment.environment.name` and `service.version` equal to the `lagunaWeb` image tag

### Requirement: Telemetry can be switched off per service
A per-service context flag (`consoleAlloy`, `webAlloy`, `whatsappAgentAlloy`, `lagunaAlloy`)
set to `off` MUST remove that service's collector, its Grafana Cloud secret references and
the app's OTLP endpoint together, leaving the service running without telemetry.

#### Scenario: console-api with telemetry off
- **WHEN** the console stack is synthesized with `consoleAlloy=off`
- **THEN** the task has no `alloy` container, no `GRAFANA_CLOUD_*` secret, and the app has no `OTEL_EXPORTER_OTLP_ENDPOINT`

#### Scenario: laguna-web with telemetry off
- **WHEN** the laguna-web stack is synthesized with `webAlloy=off`
- **THEN** the task has no `alloy` container, no `GRAFANA_CLOUD_*` secret, and the app has no `OTEL_EXPORTER_OTLP_ENDPOINT`

### Requirement: Adding a collector does not change task size
Adding the collector to a task that already runs a tunnel sidecar MUST NOT change the
task's CPU or memory. Telemetry adds no Fargate cost there.

#### Scenario: Task size unchanged
- **WHEN** the console-api or laguna-web stack is synthesized with the collector on
- **THEN** the task definition is 256 CPU / 1024 MiB, the same as with the collector off

### Requirement: whatsapp-agent's telemetry pipeline is preserved
Moving to a shared collector configuration MUST NOT change what whatsapp-agent's collector
does, including its Langfuse trace branch when enabled.

#### Scenario: Rendered whatsapp-agent configuration unchanged
- **WHEN** the marketing stack is synthesized with Langfuse on, and again with `whatsappAgentLangfuse=off`
- **THEN** each rendered `ALLOY_CONFIG` has the same configuration directives, in the same order, as the one rendered before this change

#### Scenario: Rendered configuration carries no comments
- **WHEN** any service's collector configuration is rendered
- **THEN** it contains no `//` comment lines, so a comment-only edit to the source file never changes a task definition
