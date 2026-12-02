import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { addCostStack } from '../lib/stacks/cost-stack';
import { TEST_PROJECT } from './support/harness';

// Budget/anomaly mail must reach a real inbox, and that address must never be
// committed (public repo). So the stack only exists when -c alertEmail is given.
const build = (alertEmail?: string) => {
  const app = new cdk.App();
  const stack = addCostStack(app, {
    projectName: TEST_PROJECT,
    account: '123456789012',
    alertEmail,
  });
  return { app, stack };
};

describe('CostStack gating', () => {
  test('no alert email → no cost stack in the app', () => {
    const { app, stack } = build(undefined);
    assert.equal(stack, undefined);
    assert.equal(app.node.tryFindChild(`${TEST_PROJECT}-cost`), undefined);
  });

  test('with an alert email, every budget and anomaly subscriber is that address', () => {
    const { stack } = build('ops@kuenta.test');
    assert.ok(stack);
    const template = Template.fromStack(stack);

    const budgets = Object.values(template.findResources('AWS::Budgets::Budget'));
    assert.equal(budgets.length, 1);
    const budgetSubs = (budgets[0] as any).Properties.NotificationsWithSubscribers.flatMap(
      (n: any) => n.Subscribers.map((s: any) => s.Address),
    );
    assert.ok(budgetSubs.length >= 2);
    assert.ok(budgetSubs.every((a: string) => a === 'ops@kuenta.test'), String(budgetSubs));

    const anomaly = Object.values(template.findResources('AWS::CE::AnomalySubscription'));
    const anomalySubs = anomaly.flatMap((r: any) => r.Properties.Subscribers.map((s: any) => s.Address));
    assert.deepEqual(anomalySubs, ['ops@kuenta.test']);
  });

  test('deploys to us-east-1 regardless of project region (Cost Explorer requirement)', () => {
    const { stack } = build('ops@kuenta.test');
    assert.equal(stack!.region, 'us-east-1');
  });
});
