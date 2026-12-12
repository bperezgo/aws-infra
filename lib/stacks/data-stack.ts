import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { Construct } from 'constructs';
import { CONSOLE_PUBLIC_URL } from '../console-origin';

export interface DataStackProps extends cdk.StackProps {
  projectName: string;
  vpc: ec2.IVpc;
}

export class DataStack extends cdk.Stack {
  public readonly database: rds.DatabaseInstance;
  public readonly assetsBucket: s3.Bucket;
  public readonly mediaBucket: s3.Bucket;
  public readonly cdnDomain: string;
  public readonly dbSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    const { projectName, vpc } = props;

    this.dbSecurityGroup = new ec2.SecurityGroup(this, 'DbSG', {
      vpc,
      description: 'RDS PostgreSQL',
      allowAllOutbound: false,
    });

    this.database = new rds.DatabaseInstance(this, 'Postgres', {
      instanceIdentifier: `${projectName}-postgres`,
      engine: rds.DatabaseInstanceEngine.postgres({
        // `.of()`: this aws-cdk-lib's enum stops at VER_18_3.
        version: rds.PostgresEngineVersion.of('18.4', '18'),
      }),
      // RDS rejects a major-version modify without it; major upgrades are one-way.
      allowMajorVersionUpgrade: true,
      instanceType: ec2.InstanceType.of(
        ec2.InstanceClass.T4G,
        ec2.InstanceSize.MICRO,
      ),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [this.dbSecurityGroup],
      databaseName: 'main',
      credentials: rds.Credentials.fromGeneratedSecret('dbadmin', {
        secretName: `${projectName}/rds/master`,
      }),
      allocatedStorage: 20,
      maxAllocatedStorage: 50,
      multiAz: false,
      storageEncrypted: true,
      backupRetention: cdk.Duration.days(7),
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
    });

    this.assetsBucket = new s3.Bucket(this, 'AssetsBucket', {
      bucketName: `${projectName}-laguna-assets`,
      versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Created out-of-band (public key K12A0TYQP3OGH7); private key in bryan-dev/laguna/cloudfront.
    const cfKeyGroup = cloudfront.KeyGroup.fromKeyGroupId(
      this,
      'CfKeyGroup',
      '4765a277-2318-4b39-8cfa-3b4bebc0d55e',
    );

    const cdn = new cloudfront.Distribution(this, 'CDN', {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.assetsBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
        trustedKeyGroups: [cfKeyGroup],
      },
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultRootObject: 'index.html',
      errorResponses: [
        {
          httpStatus: 404,
          responseHttpStatus: 200,
          responsePagePath: '/index.html',
        },
      ],
    });

    this.cdnDomain = cdn.distributionDomainName;

    // Grants live on the consumers' task roles (no bucket policy) so the dependency stays one-way.
    this.mediaBucket = new s3.Bucket(this, 'MediaBucket', {
      bucketName: `${projectName}-media-${this.account}`,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // With versions, deletes leave noncurrent copies and retention/expiry remove nothing.
      versioned: false,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      // XHR uploads with progress listeners trigger a CORS preflight.
      cors: [
        {
          allowedMethods: [s3.HttpMethods.POST],
          allowedOrigins: [CONSOLE_PUBLIC_URL],
          allowedHeaders: ['*'],
          maxAge: 3000,
        },
      ],
      // outbound/ has no rule: the app applies per-organization retention.
      lifecycleRules: [{ id: 'expire-unsent-uploads', prefix: 'uploads/', expiration: cdk.Duration.days(1) }],
    });

    new cdk.CfnOutput(this, 'DbEndpoint', {
      value: this.database.dbInstanceEndpointAddress,
    });

    new cdk.CfnOutput(this, 'CdnDomain', {
      value: this.cdnDomain,
    });

    new cdk.CfnOutput(this, 'MediaBucketName', {
      value: this.mediaBucket.bucketName,
    });
  }
}
