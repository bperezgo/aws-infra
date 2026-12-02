# observability/alerting Specification

## Purpose

Makes sure the one engineer running this stack hears about outages and degradation
before customers report them, is woken only for problems that need immediate
action, and can rebuild the whole alerting setup from the repository.

## Requirements

### Requirement: Public endpoints are checked from outside AWS
Each public hostname (laguna API, laguna-web, ops console, WhatsApp agent) SHALL be probed by an external synthetic check that passes only when the request travels through the Cloudflare tunnel to a healthy application and gets a successful response.

#### Scenario: Application is down
- **WHEN** the laguna task is stopped and no replacement is running
- **THEN** the laguna API check fails

#### Scenario: Tunnel is down but the task is healthy
- **WHEN** the laguna container is healthy but its cloudflared sidecar has no connection to Cloudflare
- **THEN** the laguna API check fails

### Requirement: Alerts carry a severity of page or warning
Every alert rule SHALL be labeled with exactly one severity: `page` (needs action now, any hour) or `warning` (needs action within a working day).

#### Scenario: Rule without a severity
- **WHEN** the alerting configuration contains a rule with no severity label or an unknown value
- **THEN** the apply script rejects the configuration before changing Grafana

### Requirement: Page alerts reach the engineer's phone through Grafana IRM
Alerts with severity `page` SHALL be routed to Grafana IRM so they notify the on-call engineer's phone through the Grafana IRM mobile app, able to break through Do Not Disturb, and SHALL re-notify until acknowledged.

#### Scenario: API outage at night
- **WHEN** the laguna API check has been failing for the configured page window at 03:00
- **THEN** the engineer's phone receives an IRM notification that sounds despite Do Not Disturb

#### Scenario: Page is not acknowledged
- **WHEN** a page notification is not acknowledged within the escalation interval
- **THEN** IRM notifies again

### Requirement: Warning alerts go to email and never page
Alerts with severity `warning` SHALL be delivered to the configured email address and SHALL NOT trigger a phone notification.

#### Scenario: Elevated error rate
- **WHEN** laguna's 5xx ratio exceeds its warning threshold
- **THEN** an email is sent and no IRM notification is created

### Requirement: A single Spot reclaim does not page
Page-severity availability rules SHALL require the failure to persist for at least 5 minutes, so the 2-3 minute replacement after a Fargate Spot reclaim does not page.

#### Scenario: Spot reclaim with normal recovery
- **WHEN** a Spot reclaim makes the laguna API check fail for 3 minutes and then recover
- **THEN** no page is sent

#### Scenario: Replacement task never becomes healthy
- **WHEN** the laguna API check is still failing 5 minutes after the reclaim
- **THEN** a page is sent

### Requirement: Baseline rules cover availability, database and lifecycle
The alerting configuration SHALL include at least: per-endpoint availability; RDS free storage, CPU credit balance and freeable memory; database connection saturation; laguna HTTP 5xx ratio; non-Spot task stops (OOM, essential container exit) and failed deployments. Severities: laguna API and WhatsApp agent availability, critical RDS storage and CPU credits SHALL be `page`; the rest `warning`.

#### Scenario: Database storage nearly full
- **WHEN** RDS free storage drops below the critical threshold
- **THEN** a page-severity alert fires

#### Scenario: Repeated OOM kills
- **WHEN** a service's tasks stop with an OutOfMemory reason
- **THEN** a warning-severity alert fires naming the service

#### Scenario: Console unavailable
- **WHEN** the ops console check fails for the warning window
- **THEN** a warning-severity alert fires and no page is sent

### Requirement: Loss of telemetry is itself alerted
If metrics from laguna's telemetry pipeline stop arriving, a warning SHALL fire, so a silent telemetry failure cannot hide the conditions the other rules watch.

#### Scenario: Alloy sidecar dies
- **WHEN** no laguna metrics have arrived in Grafana for 15 minutes while the laguna API check passes
- **THEN** a warning-severity alert fires reporting missing telemetry

### Requirement: Alerting configuration lives in the repository
Alert rules, contact points, the notification policy and synthetic checks SHALL be defined in version-controlled files and applied to Grafana by a repeatable, idempotent script. Personal contact details, tokens and keys SHALL NOT be committed and SHALL be supplied at apply time.

#### Scenario: Re-applying unchanged configuration
- **WHEN** the apply script runs twice against the same Grafana stack with no file changes
- **THEN** the second run changes nothing and creates no duplicates

#### Scenario: Rebuilding a lost Grafana setup
- **WHEN** alert rules are deleted by hand in the Grafana UI and the apply script is run
- **THEN** every rule defined in the repository exists again

#### Scenario: Contact email in the repository
- **WHEN** the repository is searched for the alert email address or any Grafana token
- **THEN** none is found
