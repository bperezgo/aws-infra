# observability/ecs-lifecycle-events Specification

## Purpose

Keeps a durable, queryable record of why ECS tasks stopped and when deployments
failed, so restarts, OOM kills, Spot reclaims and rollbacks can be explained and
alerted on long after ECS forgets them.

## Requirements

### Requirement: Stopped tasks are recorded
Every ECS task in the project's cluster that transitions to STOPPED SHALL produce a record in a dedicated log group that includes the service, task, stop code, stopped reason and each container's exit code and reason.

#### Scenario: Out-of-memory kill
- **WHEN** a laguna task stops because a container exceeded its memory limit
- **THEN** a record appears in the lifecycle log group naming the service, the container and the OutOfMemory reason

#### Scenario: Spot reclaim
- **WHEN** AWS reclaims a Fargate Spot task
- **THEN** a record appears whose stop code identifies the Spot interruption, distinguishable from an application crash

#### Scenario: Task outside the cluster
- **WHEN** an ECS task stops in a cluster that does not belong to this project
- **THEN** no record is written

### Requirement: Failed deployments are recorded
Every ECS deployment in the project's cluster that fails or is rolled back by the circuit breaker SHALL produce a record in the same log group.

#### Scenario: Circuit breaker rollback
- **WHEN** a new release of a service fails to reach a steady state and the circuit breaker rolls it back
- **THEN** a record appears naming the service and the failed deployment

### Requirement: Lifecycle records are retained for 30 days
Lifecycle records SHALL remain queryable for at least 30 days.

#### Scenario: Investigating a past restart
- **WHEN** an engineer queries for a task stop that happened 20 days ago
- **THEN** the record is still returned

### Requirement: Lifecycle records are readable from Grafana
The lifecycle log group SHALL be readable through the Grafana access role defined in `observability/grafana-aws-access`.

#### Scenario: Grafana alert evaluates lifecycle records
- **WHEN** a Grafana alert rule queries the lifecycle log group through the CloudWatch Logs data source
- **THEN** the query succeeds and returns the records
