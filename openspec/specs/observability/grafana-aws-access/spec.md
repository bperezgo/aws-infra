# observability/grafana-aws-access Specification

## Purpose

Lets Grafana Cloud read the operational signals that only AWS holds (CloudWatch
metrics and log groups) so dashboards and alerts live in one place, without giving
Grafana any ability to change the account.

## Requirements

### Requirement: Grafana reads AWS signals through an assumable read-only role
The infrastructure SHALL provide an IAM role that Grafana Cloud's AWS account can assume to read CloudWatch metrics and CloudWatch Logs for this project. The role SHALL grant no write, delete or configuration permissions on any AWS service.

#### Scenario: Grafana queries RDS metrics
- **WHEN** the Grafana CloudWatch data source assumes the role and requests the RDS instance's `CPUCreditBalance`, `FreeStorageSpace` or `FreeableMemory`
- **THEN** the metrics are returned

#### Scenario: Grafana queries container logs
- **WHEN** the data source assumes the role and runs a Logs Insights query on an ECS service log group
- **THEN** the matching log lines are returned

#### Scenario: Write attempt is denied
- **WHEN** a caller holding the role attempts any mutating action (for example `logs:DeleteLogGroup`, `cloudwatch:PutMetricAlarm` or `iam:*`)
- **THEN** AWS denies the request

### Requirement: Role assumption requires Grafana's account and external ID
The role's trust policy SHALL allow only the configured Grafana Cloud AWS account to assume it, and only when the configured external ID is presented.

#### Scenario: Assumption without the external ID
- **WHEN** the Grafana account calls `sts:AssumeRole` without the external ID or with a different one
- **THEN** the assumption is denied

#### Scenario: Assumption from another account
- **WHEN** any AWS account other than the configured Grafana account attempts to assume the role
- **THEN** the assumption is denied

### Requirement: Grafana access is opt-in and validated
The Grafana access role SHALL be created only when both the Grafana account ID and the external ID are supplied as deployment configuration. A partial or malformed configuration SHALL fail synthesis, and neither value SHALL be committed to the repository.

#### Scenario: Configuration not supplied
- **WHEN** the app is synthesized without the Grafana account ID and external ID (as in the offline pre-commit and CI synth)
- **THEN** synthesis succeeds and no Grafana access role is produced

#### Scenario: Only one value supplied
- **WHEN** the app is synthesized with the Grafana account ID but no external ID, or vice versa
- **THEN** synthesis fails with an error naming the missing value

#### Scenario: Malformed account ID
- **WHEN** the Grafana account ID is not a 12-digit AWS account ID
- **THEN** synthesis fails with a validation error
