import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { EcrStack } from './ecr-stack';

export interface CiStackProps extends cdk.StackProps {
  projectName: string;
  ecr: EcrStack;
  githubOwner: string;
}

/** An account allows only ONE OIDC provider for token.actions.githubusercontent.com. */
export class CiStack extends cdk.Stack {
  public readonly lagunaPushRole: iam.Role;
  public readonly marketingPushRole: iam.Role;

  constructor(scope: Construct, id: string, props: CiStackProps) {
    super(scope, id, props);

    const { ecr, githubOwner } = props;

    const provider = new iam.OpenIdConnectProvider(this, 'GitHubOidc', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
    });

    this.lagunaPushRole = this.makePushRole({
      id: 'LagunaPushRole',
      roleName: 'gha-laguna-ecr-push',
      provider,
      githubOwner,
      githubRepo: 'laguna-escondida-backend',
      // Monorepo: only `cloud/v*` releases touch AWS (`edge/v*`, `landing/v*` don't).
      tagPattern: 'cloud/v*',
      repositoryArns: [ecr.laguna.repositoryArn, ecr.lagunaWeb.repositoryArn],
    });

    new cdk.CfnOutput(this, 'LagunaPushRoleArn', {
      value: this.lagunaPushRole.roleArn,
      description: 'Paste into laguna-escondida-backend repo as AWS_ROLE_ARN var',
    });

    this.marketingPushRole = this.makePushRole({
      id: 'MarketingPushRole',
      roleName: 'gha-marketing-ecr-push',
      provider,
      githubOwner,
      githubRepo: 'marketing-app',
      // Repo opted into GitHub's immutable OIDC subject: `repo:<owner>@<ownerId>/<repo>@<repoId>:...`.
      immutableSubject: { ownerId: '42921391', repoId: '1377597523' },
      tagPattern: 'v*',
      repositoryArns: [
        ecr.whatsappAgent.repositoryArn,
        ecr.marketingMigrations.repositoryArn,
        ecr.consoleApi.repositoryArn,
        ecr.catalogImport.repositoryArn,
        ecr.videoConverter.repositoryArn,
      ],
    });

    new cdk.CfnOutput(this, 'MarketingPushRoleArn', {
      value: this.marketingPushRole.roleArn,
      description: 'Set as AWS_ROLE_ARN repo variable in marketing-app',
    });
  }

  private makePushRole(params: {
    id: string;
    roleName: string;
    provider: iam.IOpenIdConnectProvider;
    githubOwner: string;
    githubRepo: string;
    tagPattern: string;
    repositoryArns: string[];
    immutableSubject?: { ownerId: string; repoId: string };
  }): iam.Role {
    const { id, roleName, provider, githubOwner, githubRepo, tagPattern, repositoryArns, immutableSubject } = params;

    const subjectRepo = immutableSubject
      ? `${githubOwner}@${immutableSubject.ownerId}/${githubRepo}@${immutableSubject.repoId}`
      : `${githubOwner}/${githubRepo}`;

    const role = new iam.Role(this, id, {
      roleName,
      maxSessionDuration: cdk.Duration.hours(1),
      assumedBy: new iam.FederatedPrincipal(
        provider.openIdConnectProviderArn,
        {
          StringEquals: {
            'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          },
          StringLike: {
            'token.actions.githubusercontent.com:sub': `repo:${subjectRepo}:ref:refs/tags/${tagPattern}`,
          },
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
    });

    // The auth token is account-wide; it can't be scoped to a repo.
    role.addToPolicy(new iam.PolicyStatement({
      actions: ['ecr:GetAuthorizationToken'],
      resources: ['*'],
    }));

    // Pull too: the release workflow's Trivy scan reads the image back after pushing.
    role.addToPolicy(new iam.PolicyStatement({
      actions: [
        'ecr:BatchCheckLayerAvailability',
        'ecr:BatchGetImage',
        'ecr:GetDownloadUrlForLayer',
        'ecr:CompleteLayerUpload',
        'ecr:InitiateLayerUpload',
        'ecr:PutImage',
        'ecr:UploadLayerPart',
      ],
      resources: repositoryArns,
    }));

    return role;
  }
}
