# observability/database-monitoring Specification

## Purpose

Exposes the shared Postgres instance's internal health (connections, locks, slow
queries, database sizes) in Grafana, so the first scaling wall is seen coming
rather than discovered by customers.

## Requirements

### Requirement: Postgres internals are exported to Grafana
The shared Postgres instance's connection counts (per database and state), maximum connections, lock waits, per-database size and transaction rates SHALL be available as metrics in Grafana Cloud.

#### Scenario: Connection headroom is visible
- **WHEN** an engineer opens the database dashboard
- **THEN** current connections per database and the instance's `max_connections` are shown together

#### Scenario: All databases on the shared instance are covered
- **WHEN** laguna, marketing and console databases all have open connections
- **THEN** each database appears as a separate series

### Requirement: Slow query statistics are exported
Aggregated query statistics (calls, total and mean execution time per normalized query) SHALL be exported, so the most expensive queries can be ranked without reading logs. Query text SHALL NOT include bound parameter values.

#### Scenario: Finding the most expensive query
- **WHEN** an engineer ranks queries by total execution time over the last day
- **THEN** the top normalized queries and their call counts are shown, with literals replaced by placeholders

### Requirement: Monitoring uses a least-privilege database role
Database metrics SHALL be collected by a dedicated role that can read statistics views but cannot read or modify application table data. Its credentials SHALL live in Secrets Manager, never in the template or repository.

#### Scenario: Monitoring role reads application data
- **WHEN** the monitoring role attempts to `SELECT` from an application table
- **THEN** Postgres denies the query

#### Scenario: Credentials in the synthesized template
- **WHEN** the services stack is synthesized
- **THEN** the template references the monitoring credentials by secret, and contains no password or connection string value

### Requirement: Database monitoring never affects the application
Collecting database metrics SHALL NOT be able to stop or restart the laguna application container. A collection failure SHALL surface as missing metrics only.

#### Scenario: Monitoring credentials are wrong
- **WHEN** the monitoring role's password is invalid
- **THEN** laguna keeps serving requests and the database metrics stop arriving in Grafana
