import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { EcrStack } from '../lib/stacks/ecr-stack';
import { synthEcr, synthMarketing } from './support/harness';

describe('EcrStack — release tag integrity', () => {
  const { template } = synthEcr();
  const repos = Object.values(template.findResources('AWS::ECR::Repository')) as any[];

  test('owns the seven release repos', () => {
    assert.deepEqual(repos.map((r) => r.Properties.RepositoryName).sort(), [
      'catalog-import',
      'console-api',
      'laguna-escondida',
      'laguna-web',
      'marketing-migrations',
      'video-converter',
      'whatsapp-agent',
    ]);
  });

  test('every repo has IMMUTABLE tags, so a released tag cannot be re-pointed', () => {
    // MUTABLE (the default) lets a push-role session overwrite a deployed tag
    // like v1.2.14; the next deploy or RunTask would pull the new bytes with
    // image-tags.json unchanged.
    for (const r of repos) {
      assert.equal(
        r.Properties.ImageTagMutability,
        'IMMUTABLE',
        `${r.Properties.RepositoryName} must have immutable tags`,
      );
    }
  });

  test('lifecycle only expires untagged images, never a release tag', () => {
    // A count-based rule over ALL images deletes digests slow-moving services are still
    // pinned to. Untagged images referenced by a tagged index are never expired (buildx attestations).
    for (const r of repos) {
      const policy = JSON.parse(r.Properties.LifecyclePolicy.LifecyclePolicyText);
      assert.ok(policy.rules.length > 0, `${r.Properties.RepositoryName} has no lifecycle rule`);
      for (const rule of policy.rules) {
        assert.equal(
          rule.selection.tagStatus,
          'untagged',
          `${r.Properties.RepositoryName} rule ${rule.rulePriority} can expire tagged images`,
        );
      }
    }
  });
});

describe('EcrStack — video converter repo', () => {
  test('video-converter is immutable and retained', () => {
    synthEcr().template.hasResource('AWS::ECR::Repository', {
      Properties: Match.objectLike({
        RepositoryName: 'video-converter',
        ImageTagMutability: 'IMMUTABLE',
      }),
      DeletionPolicy: 'Retain',
    });
  });
});

describe('EcrStack — video converter pull policy', () => {
  const lambdaPull = {
    Effect: 'Allow',
    Principal: { Service: 'lambda.amazonaws.com' },
    Action: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'],
    Condition: {
      StringLike: {
        'aws:sourceArn': {
          'Fn::Join': [
            '',
            ['arn:', { Ref: 'AWS::Partition' }, ':lambda:us-east-1:123456789012:function:*'],
          ],
        },
      },
    },
  };

  const policyStatements = (template: Template): unknown[] => {
    const repo = Object.values(template.findResources('AWS::ECR::Repository')).find(
      (r: any) => r.Properties.RepositoryName === 'video-converter',
    ) as any;
    return repo.Properties.RepositoryPolicyText.Statement;
  };

  const ecrTemplateFromMarketingApp = (context: Record<string, unknown>): Template => {
    const { stack } = synthMarketing(context);
    return Template.fromStack(stack.node.root.node.findChild('bryan-test-ecr') as EcrStack);
  };

  test('lets only Lambda functions in this account pull, standing alone', () => {
    assert.deepEqual(policyStatements(synthEcr().template), [lambdaPull]);
  });

  test('is unchanged once MarketingStack builds the function', () => {
    assert.deepEqual(policyStatements(ecrTemplateFromMarketingApp({})), [lambdaPull]);
  });

  test('is unchanged with staffVideo=off', () => {
    assert.deepEqual(policyStatements(ecrTemplateFromMarketingApp({ staffVideo: 'off' })), [
      lambdaPull,
    ]);
  });
});
