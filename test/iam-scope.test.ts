import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Template } from 'aws-cdk-lib/assertions';
import { synthConsole, synthLagunaWeb, synthMarketing, synthServices } from './support/harness';

// ECS Exec with DEFAULT logging makes CDK grant logs:PutLogEvents on "*": one task
// could forge lines in any log group (incl. the dbadmin output run-sql.sh prints).
const statements = (template: Template) =>
  Object.values(template.findResources('AWS::IAM::Policy')).flatMap(
    (p: any) => p.Properties.PolicyDocument.Statement as any[],
  );
const actionsOf = (s: any): string[] => [].concat(s.Action);

const stacks: Array<[string, () => { template: Template }]> = [
  ['services', () => synthServices()],
  ['web', () => synthLagunaWeb()],
  ['console', () => synthConsole()],
  ['marketing', () => synthMarketing()],
];

describe('IAM scope — no task role writes to every log group', () => {
  for (const [name, synth] of stacks) {
    test(`${name}: no policy allows logs writes on Resource "*"`, () => {
      for (const s of statements(synth().template)) {
        const writes = actionsOf(s).filter((a) =>
          ['logs:PutLogEvents', 'logs:CreateLogStream'].includes(a),
        );
        assert.ok(
          !(writes.length > 0 && s.Resource === '*'),
          `${name}: ${writes.join(',')} granted on "*"`,
        );
      }
    });
  }
});

describe('IAM scope — no S3 access on "*" or a whole bucket\'s objects', () => {
  const s3Stacks = stacks.filter(([name]) => ['console', 'marketing'].includes(name));
  for (const [name, synth] of s3Stacks) {
    test(`${name}: no s3: action on "*" or <bucket-arn>/*`, () => {
      for (const s of statements(synth().template)) {
        if (!actionsOf(s).some((a) => a.startsWith('s3:'))) continue;
        for (const r of [].concat(s.Resource)) {
          assert.notEqual(r, '*', `${name}: ${actionsOf(s).join(',')} granted on "*"`);
          assert.ok(
            !JSON.stringify(r).endsWith('"/*"]]}') && !/^arn:[^:]+:s3:::[^/]+\/\*$/.test(String(r)),
            `${name}: ${actionsOf(s).join(',')} granted on a whole bucket's objects`,
          );
        }
      }
    });
  }
});
