import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Match } from 'aws-cdk-lib/assertions';
import { synthMonitoring, synthNetwork, TEST_PROJECT } from './support/harness';

const CLUSTER_ARN = `arn:aws:ecs:us-east-1:123456789012:cluster/${TEST_PROJECT}-cluster`;
const SERVICE_ARN_PREFIX = `arn:aws:ecs:us-east-1:123456789012:service/${TEST_PROJECT}-cluster/`;
const LIFECYCLE_GROUP = `/aws/events/${TEST_PROJECT}/ecs-lifecycle`;

// spec: observability/ecs-lifecycle-events. ECS forgets stopped tasks after ~1h;
// these rules keep "why did laguna restart" answerable (and alertable) for 30 days.
describe('MonitoringStack — ECS lifecycle events', () => {
  const { template } = synthMonitoring();

  test('lifecycle log group keeps records for 30 days', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: LIFECYCLE_GROUP,
      RetentionInDays: 30,
    });
  });

  test('the cluster it filters on is the one NetworkStack creates', () => {
    // Derived from projectName instead of a cross-stack import (no export lock);
    // this pins the two names together.
    synthNetwork().template.hasResourceProperties('AWS::ECS::Cluster', {
      ClusterName: `${TEST_PROJECT}-cluster`,
    });
  });

  test('records every STOPPED task in this project\'s cluster only', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.ecs'],
        'detail-type': ['ECS Task State Change'],
        detail: { clusterArn: [CLUSTER_ARN], lastStatus: ['STOPPED'] },
      },
      Targets: Match.arrayWith([Match.objectLike({ Arn: Match.anyValue() })]),
    });
  });

  test('records failed deployments for services in this cluster only', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.ecs'],
        'detail-type': ['ECS Deployment State Change'],
        detail: { eventName: ['SERVICE_DEPLOYMENT_FAILED'] },
        resources: [{ prefix: SERVICE_ARN_PREFIX }],
      },
    });
  });

  test('both rules deliver to the lifecycle log group', () => {
    const rules = Object.values(template.findResources('AWS::Events::Rule')) as any[];
    assert.equal(rules.length, 2);
    for (const r of rules) {
      assert.equal(
        r.Properties.Targets[0].Arn,
        `arn:aws:logs:us-east-1:123456789012:log-group:${LIFECYCLE_GROUP}`,
      );
    }
  });

  test('EventBridge may write to the group via a native resource policy (no custom-resource Lambda)', () => {
    template.resourceCountIs('AWS::Lambda::Function', 0);
    template.hasResourceProperties('AWS::Logs::ResourcePolicy', {
      PolicyDocument: Match.serializedJson(
        Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              Principal: { Service: Match.arrayWith(['events.amazonaws.com']) },
            }),
          ]),
        }),
      ),
    });
  });

  test('no Grafana role without Grafana context', () => {
    template.resourceCountIs('AWS::IAM::Role', 0);
  });
});

// spec: observability/grafana-aws-access. Grafana reads AWS-only signals; it
// must never be able to change anything, and only Grafana (with our external ID)
// can assume the role.
describe('MonitoringStack — Grafana read-only role', () => {
  const GRAFANA = { awsAccountId: '008923505280', externalId: 'ext-abc-123' };
  const { template } = synthMonitoring(GRAFANA);

  const roles = () => Object.values(template.findResources('AWS::IAM::Role')) as any[];
  const grafanaStatements = () =>
    Object.values(template.findResources('AWS::IAM::Policy'))
      .concat(roles().flatMap((r: any) => (r.Properties.Policies ?? []).map((p: any) => ({ Properties: p }))))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement as any[]);
  const actions = () => grafanaStatements().flatMap((s: any) => ([] as string[]).concat(s.Action));

  test('exactly one role, trusted only by the Grafana account with the external ID', () => {
    assert.equal(roles().length, 1);
    const trust = roles()[0].Properties.AssumeRolePolicyDocument.Statement;
    assert.equal(trust.length, 1);
    assert.equal(trust[0].Action, 'sts:AssumeRole');
    assert.deepEqual(JSON.stringify(trust[0].Principal), JSON.stringify({
      AWS: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, `:iam::${GRAFANA.awsAccountId}:root`]] },
    }));
    assert.deepEqual(trust[0].Condition, { StringEquals: { 'sts:ExternalId': GRAFANA.externalId } });
  });

  test('can read CloudWatch metrics (RDS CPU credits, storage, memory)', () => {
    for (const a of ['cloudwatch:GetMetricData', 'cloudwatch:ListMetrics']) {
      assert.ok(actions().includes(a), `missing ${a}`);
    }
  });

  test('log queries are scoped to /ecs/* and the lifecycle group', () => {
    const scoped = grafanaStatements().filter((s: any) => ([] as string[]).concat(s.Action).includes('logs:StartQuery'));
    assert.equal(scoped.length, 1);
    assert.deepEqual(([] as string[]).concat(scoped[0].Resource).sort(), [
      'arn:aws:logs:us-east-1:123456789012:log-group:/aws/events/bryan-test/ecs-lifecycle:*',
      'arn:aws:logs:us-east-1:123456789012:log-group:/ecs/*',
    ]);
    for (const a of ['logs:GetLogEvents', 'logs:FilterLogEvents']) {
      assert.ok(([] as string[]).concat(scoped[0].Action).includes(a), `missing ${a}`);
    }
  });

  test('grants no mutating or IAM action', () => {
    const bad = actions().filter((a: string) =>
      /^iam:|^sts:|:(Put|Delete|Create|Update|Set|Tag|Untag|Disable|Enable|Associate|Disassociate)/.test(a) || a.includes('*'),
    );
    assert.deepEqual(bad, []);
  });

  test('exports the role ARN for the Grafana data source', () => {
    template.hasOutput('GrafanaRoleArn', {});
  });
});
