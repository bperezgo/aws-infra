# cost-alerting Specification

## Purpose

Makes sure AWS budget and cost-anomaly notifications reach a real inbox, so
unexpected spend is caught early, without the address ever being committed to the
public repository.

## Requirements

### Requirement: Cost notifications go to a deploy-time address
The monthly budget notifications (80% actual, 100% forecast) and cost-anomaly alerts SHALL be sent to an email address supplied as deployment configuration. The address SHALL NOT be written in the repository.

#### Scenario: Address supplied at deploy
- **WHEN** the cost stack is deployed with an alert email in the deployment configuration
- **THEN** every budget and anomaly subscription targets that address

#### Scenario: Repository contents
- **WHEN** the repository is searched for the real alert address
- **THEN** it is not found

### Requirement: Cost stack is not synthesized without a valid address
The cost stack SHALL be synthesized only when an alert email is supplied, and a supplied value that is not a valid email address, or is the placeholder `alerts@example.com`, SHALL fail synthesis. Other stacks SHALL synthesize normally without it.

#### Scenario: Offline synth without the address
- **WHEN** the app is synthesized without an alert email (as in the pre-commit hook and CI)
- **THEN** synthesis succeeds and the cost stack is absent

#### Scenario: Placeholder supplied
- **WHEN** the alert email is `alerts@example.com`
- **THEN** synthesis fails with an error saying a real address is required

#### Scenario: Malformed address
- **WHEN** the alert email is not a valid email address
- **THEN** synthesis fails with a validation error
