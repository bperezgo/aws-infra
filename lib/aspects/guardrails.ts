import {
  Annotations,
  CfnDeletionPolicy,
  CfnResource,
  IAspect,
  Stack,
} from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as rds from 'aws-cdk-lib/aws-rds';
import { IConstruct } from 'constructs';

const STATEFUL_TYPES = new Set<string>([
  'AWS::S3::Bucket',
  'AWS::RDS::DBInstance',
  'AWS::ECR::Repository',
  'AWS::EFS::FileSystem',
]);

const SAFE_DELETION_POLICIES = new Set<CfnDeletionPolicy>([
  CfnDeletionPolicy.RETAIN,
  CfnDeletionPolicy.SNAPSHOT,
]);

/** Must never flag the intentional cost tradeoffs (single-AZ RDS, public-subnet tasks, Spot). */
export class Guardrails implements IAspect {
  visit(node: IConstruct): void {
    if (!(node instanceof CfnResource)) return;

    if (node.cfnResourceType === 'AWS::EC2::NatGateway') {
      this.err(node, 'NAT gateways are banned — use VPC endpoints (network-stack.ts).');
    }

    if (STATEFUL_TYPES.has(node.cfnResourceType)) {
      const policy = node.cfnOptions.deletionPolicy;
      if (!policy || !SAFE_DELETION_POLICIES.has(policy)) {
        this.err(
          node,
          `${node.cfnResourceType} must set RemovalPolicy RETAIN or SNAPSHOT ` +
            `(no silent data loss). Found: ${policy ?? 'Delete/none'}.`,
        );
      }
    }

    if (node instanceof s3.CfnBucket) {
      if (!this.allPublicAccessBlocked(node)) {
        this.err(node, 'S3 bucket must block ALL public access.');
      }
      if (!this.hasEncryption(node)) {
        this.err(node, 'S3 bucket must enable server-side encryption.');
      }
    }

    if (node instanceof rds.CfnDBInstance) {
      if (Stack.of(node).resolve(node.storageEncrypted) !== true) {
        this.err(node, 'RDS instance must set storageEncrypted: true.');
      }
    }
  }

  private err(node: CfnResource, msg: string): void {
    Annotations.of(node).addError(`[Guardrails] ${msg}`);
  }

  private allPublicAccessBlocked(bucket: s3.CfnBucket): boolean {
    const cfg = Stack.of(bucket).resolve(bucket.publicAccessBlockConfiguration);
    if (!cfg || typeof cfg !== 'object') return false;
    // Resolved key casing varies.
    const lower: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(cfg)) lower[k.toLowerCase()] = v;
    return (
      lower['blockpublicacls'] === true &&
      lower['blockpublicpolicy'] === true &&
      lower['ignorepublicacls'] === true &&
      lower['restrictpublicbuckets'] === true
    );
  }

  private hasEncryption(bucket: s3.CfnBucket): boolean {
    const enc = Stack.of(bucket).resolve(bucket.bucketEncryption);
    return !!enc && typeof enc === 'object';
  }
}
