import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export const VIDEO_CONVERTER_REPO = 'video-converter';

export interface EcrStackProps extends cdk.StackProps {
  projectName: string;
}

/**
 * IMMUTABLE so a CI push-role session can't re-push a deployed tag with unreviewed bytes.
 * Only UNTAGGED images expire: a count rule deleted digests slow services still pinned.
 */
const RELEASE_REPO_PROPS: Partial<ecr.RepositoryProps> = {
  removalPolicy: cdk.RemovalPolicy.RETAIN,
  emptyOnDelete: false,
  imageScanOnPush: true,
  imageTagMutability: ecr.TagMutability.IMMUTABLE,
  lifecycleRules: [
    {
      description: 'Expire untagged images after 14 days (release tags are kept)',
      tagStatus: ecr.TagStatus.UNTAGGED,
      maxImageAge: cdk.Duration.days(14),
    },
  ],
};

export class EcrStack extends cdk.Stack {
  public readonly laguna: ecr.Repository;
  public readonly whatsappAgent: ecr.Repository;
  public readonly marketingMigrations: ecr.Repository;
  public readonly consoleApi: ecr.Repository;
  public readonly catalogImport: ecr.Repository;
  public readonly lagunaWeb: ecr.Repository;
  public readonly videoConverter: ecr.Repository;

  constructor(scope: Construct, id: string, props: EcrStackProps) {
    super(scope, id, props);

    this.laguna = new ecr.Repository(this, 'LagunaRepo', {
      repositoryName: 'laguna-escondida',
      ...RELEASE_REPO_PROPS,
    });

    this.whatsappAgent = new ecr.Repository(this, 'WhatsappAgentRepo', {
      repositoryName: 'whatsapp-agent',
      ...RELEASE_REPO_PROPS,
    });
    this.marketingMigrations = new ecr.Repository(this, 'MarketingMigrationsRepo', {
      repositoryName: 'marketing-migrations',
      ...RELEASE_REPO_PROPS,
    });
    this.consoleApi = new ecr.Repository(this, 'ConsoleApiRepo', {
      repositoryName: 'console-api',
      ...RELEASE_REPO_PROPS,
    });
    this.catalogImport = new ecr.Repository(this, 'CatalogImportRepo', {
      repositoryName: 'catalog-import',
      ...RELEASE_REPO_PROPS,
    });

    this.lagunaWeb = new ecr.Repository(this, 'LagunaWebRepo', {
      repositoryName: 'laguna-web',
      ...RELEASE_REPO_PROPS,
    });

    this.videoConverter = new ecr.Repository(this, 'VideoConverterRepo', {
      repositoryName: VIDEO_CONVERTER_REPO,
      ...RELEASE_REPO_PROPS,
    });
    this.videoConverter.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
        actions: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'],
        conditions: {
          StringLike: {
            'aws:sourceArn': this.formatArn({
              service: 'lambda',
              resource: 'function',
              resourceName: '*',
              arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
            }),
          },
        },
      }),
    );

    new cdk.CfnOutput(this, 'LagunaRepoUri', {
      value: this.laguna.repositoryUri,
      description: 'docker tag / push target for laguna backend',
    });
  }
}
