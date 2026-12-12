import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Match } from 'aws-cdk-lib/assertions';
import { synthData, TEST_PROJECT } from './support/harness';

const MEDIA_BUCKET = `${TEST_PROJECT}-media-123456789012`;

describe('DataStack', () => {
  const { template } = synthData();

  test('assets bucket blocks all public access', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: `${TEST_PROJECT}-laguna-assets`,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
  });

  test('assets bucket is retained on stack deletion', () => {
    template.hasResource('AWS::S3::Bucket', {
      Properties: Match.objectLike({ BucketName: `${TEST_PROJECT}-laguna-assets` }),
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
  });

  test('RDS instance is encrypted and deletion-protected', () => {
    template.hasResourceProperties('AWS::RDS::DBInstance', {
      StorageEncrypted: true,
      DeletionProtection: true,
      DBInstanceIdentifier: `${TEST_PROJECT}-postgres`,
    });
  });

  test('RDS instance snapshots on delete (no silent data loss)', () => {
    template.hasResource('AWS::RDS::DBInstance', {
      DeletionPolicy: 'Snapshot',
    });
  });

  test('DB security group is not open to all outbound', () => {
    // allowAllOutbound:false makes CDK emit a 255.255.255.255/32 deny-all placeholder;
    // its presence proves egress is locked down.
    template.hasResourceProperties('AWS::EC2::SecurityGroup', {
      GroupDescription: 'RDS PostgreSQL',
      SecurityGroupEgress: Match.arrayWith([
        Match.objectLike({ CidrIp: '255.255.255.255/32' }),
      ]),
    });
  });
});

describe('DataStack — staff media bucket', () => {
  const { template } = synthData();

  const media = () => {
    const found = Object.values(
      template.findResources('AWS::S3::Bucket', {
        Properties: { BucketName: MEDIA_BUCKET },
      }),
    ) as any[];
    assert.equal(found.length, 1, `expected one bucket named ${MEDIA_BUCKET}`);
    return found[0];
  };

  test('is private and SSE-S3 encrypted', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: MEDIA_BUCKET,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          Match.objectLike({
            ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' },
          }),
        ],
      },
    });
  });

  test('ACLs are disabled (BucketOwnerEnforced)', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: MEDIA_BUCKET,
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
    });
  });

  test('bucket policy denies non-TLS requests', () => {
    const [logicalId] = Object.entries(
      template.findResources('AWS::S3::Bucket', { Properties: { BucketName: MEDIA_BUCKET } }),
    )[0];
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      Bucket: { Ref: logicalId },
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Action: 's3:*',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      },
    });
  });

  test('is retained on stack deletion and replacement', () => {
    const b = media();
    assert.equal(b.DeletionPolicy, 'Retain');
    assert.equal(b.UpdateReplacePolicy, 'Retain');
  });

  test('is not versioned, so a delete really removes the file', () => {
    assert.notEqual(media().Properties.VersioningConfiguration?.Status, 'Enabled');
  });

  test('CORS: exactly one rule, POST from the console origin only', () => {
    const rules = media().Properties.CorsConfiguration?.CorsRules;
    assert.equal(rules?.length, 1);
    assert.deepEqual(rules[0].AllowedMethods, ['POST']);
    assert.deepEqual(rules[0].AllowedOrigins, ['https://console.encargadoai.com']);
  });

  test('unsent uploads expire after 1 day; outbound/ has no lifecycle rule', () => {
    const rules: any[] = media().Properties.LifecycleConfiguration?.Rules ?? [];
    assert.ok(
      rules.some(
        (r) => r.Status === 'Enabled' && r.Prefix === 'uploads/' && r.ExpirationInDays === 1,
      ),
      'no enabled uploads/ rule expiring after 1 day',
    );
    for (const r of rules) {
      const prefix = r.Prefix ?? r.Filter?.Prefix ?? '';
      assert.notEqual(prefix, '', 'a lifecycle rule applies to the whole bucket');
      assert.ok(!prefix.startsWith('outbound/'), 'a lifecycle rule applies to outbound/');
    }
  });
});
