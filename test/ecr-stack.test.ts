import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { synthEcr } from './support/harness';

// Release-driven deploys trust that the tag in image-tags.json names ONE image.
// These pin the two ECR settings that make that true.
describe('EcrStack — release tag integrity', () => {
  const { template } = synthEcr();
  const repos = Object.values(template.findResources('AWS::ECR::Repository')) as any[];

  test('owns the six release repos', () => {
    assert.deepEqual(repos.map((r) => r.Properties.RepositoryName).sort(), [
      'catalog-import',
      'console-api',
      'laguna-escondida',
      'laguna-web',
      'marketing-migrations',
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
    // A count-based rule over ALL images deletes the digest a slow-moving
    // service (console-api, laguna-web) is still pinned to, and its next Spot
    // placement fails to pull. Untagged images referenced by a tagged image
    // index are never expired by ECR, so this is safe for buildx attestations.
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
