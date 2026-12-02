import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { loadOpsConfig } from '../lib/config';

// Optional, deploy-time-only ops context (grafana-ops-baseline). The repo is
// public, so none of these live in cdk.json; absent means "feature off", and a
// partial or malformed value fails synth instead of deploying something half-wired.
const load = (context: Record<string, unknown>) => loadOpsConfig(new cdk.App({ context }));

describe('loadOpsConfig — Grafana access', () => {
  test('absent context means no Grafana access', () => {
    assert.equal(load({}).grafana, undefined);
  });

  test('both values give a Grafana config', () => {
    assert.deepEqual(load({ grafanaAwsAccountId: '008923505280', grafanaExternalId: 'abc-123' }).grafana, {
      awsAccountId: '008923505280',
      externalId: 'abc-123',
    });
  });

  test('account ID without external ID fails, naming the missing value', () => {
    assert.throws(() => load({ grafanaAwsAccountId: '008923505280' }), /grafanaExternalId/);
  });

  test('external ID without account ID fails, naming the missing value', () => {
    assert.throws(() => load({ grafanaExternalId: 'abc-123' }), /grafanaAwsAccountId/);
  });

  test('a malformed account ID fails', () => {
    assert.throws(
      () => load({ grafanaAwsAccountId: '1234', grafanaExternalId: 'abc-123' }),
      /12-digit/,
    );
  });

  test('empty strings count as absent (offline synth passes -c key=)', () => {
    assert.equal(load({ grafanaAwsAccountId: '', grafanaExternalId: '' }).grafana, undefined);
  });
});

describe('loadOpsConfig — alert email', () => {
  test('absent means no alert email', () => {
    assert.equal(load({}).alertEmail, undefined);
  });

  test('a valid address is returned', () => {
    assert.equal(load({ alertEmail: 'ops@kuenta.test' }).alertEmail, 'ops@kuenta.test');
  });

  test('the scrubbed placeholder is rejected', () => {
    assert.throws(() => load({ alertEmail: 'alerts@example.com' }), /real address/);
  });

  test('a malformed address is rejected', () => {
    assert.throws(() => load({ alertEmail: 'not-an-email' }), /alertEmail/);
  });
});
