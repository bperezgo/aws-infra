import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Template } from 'aws-cdk-lib/assertions';
import { synthConsole, synthLagunaWeb, synthMarketing, synthServices } from './support/harness';

// Workload IAM scoping across every EcsService stack. ECS Exec with the
// cluster's DEFAULT logging makes CDK grant each task role logs:PutLogEvents on
// "*", so one compromised task could forge lines in any log group (including
// the dbadmin output run-sql.sh prints as the task's result).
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
