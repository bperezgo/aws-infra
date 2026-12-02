import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import { Construct } from 'constructs';

export interface EcrStackProps extends cdk.StackProps {
  projectName: string;
}

/**
 * Shared by every release repo. RETAIN + emptyOnDelete:false: destroying a stack
 * must never wipe the image registry.
 *
 * IMMUTABLE tags: a release tag in image-tags.json must name exactly one image.
 * With MUTABLE tags, anything holding a CI push-role session could re-push
 * v1.2.14 and the next deploy or RunTask would pull those bytes unreviewed. A
 * re-run of a release that already pushed its tag now fails at push; cut a new
 * patch tag instead.
 *
 * Lifecycle expires UNTAGGED images only. A count rule over all images deleted
 * the digest a slow-moving service (console-api, laguna-web) was still pinned
 * to. Release tags are kept; ECR never expires an untagged manifest that a
 * tagged image index still references (buildx attestations are safe).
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

  constructor(scope: Construct, id: string, props: EcrStackProps) {
    super(scope, id, props);

    this.laguna = new ecr.Repository(this, 'LagunaRepo', {
      repositoryName: 'laguna-escondida',
      ...RELEASE_REPO_PROPS,
    });

    // marketing-app publishes two images per release: the service, and its SQL
    // migrations baked onto the migrate CLI (run as a one-off task before the
    // service rolls — see DbAdminStack).
    this.whatsappAgent = new ecr.Repository(this, 'WhatsappAgentRepo', {
      repositoryName: 'whatsapp-agent',
      ...RELEASE_REPO_PROPS,
    });
    this.marketingMigrations = new ecr.Repository(this, 'MarketingMigrationsRepo', {
      repositoryName: 'marketing-migrations',
      ...RELEASE_REPO_PROPS,
    });
    // marketing-app's operations console: console-api with the built console-web.
    this.consoleApi = new ecr.Repository(this, 'ConsoleApiRepo', {
      repositoryName: 'console-api',
      ...RELEASE_REPO_PROPS,
    });
    // marketing-app's agent catalog importer, run as a one-off task after migrations.
    this.catalogImport = new ecr.Repository(this, 'CatalogImportRepo', {
      repositoryName: 'catalog-import',
      ...RELEASE_REPO_PROPS,
    });

    // laguna's operations UI (Next.js standalone), released with the backend's v* tag.
    this.lagunaWeb = new ecr.Repository(this, 'LagunaWebRepo', {
      repositoryName: 'laguna-web',
      ...RELEASE_REPO_PROPS,
    });

    new cdk.CfnOutput(this, 'LagunaRepoUri', {
      value: this.laguna.repositoryUri,
      description: 'docker tag / push target for laguna backend',
    });
  }
}
