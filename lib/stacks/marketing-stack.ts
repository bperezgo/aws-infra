import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as awsEcr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { Construct } from 'constructs';
import { otlpForwardAlloyConfig, TELEMETRY_ENV } from '../alloy-config';
import { EcsService } from '../constructs/ecs-service';
import { EcrStack, VIDEO_CONVERTER_REPO } from './ecr-stack';

export interface MarketingStackProps extends cdk.StackProps {
  projectName: string;
  vpc: ec2.IVpc;
  cluster: ecs.ICluster;
  namespace: servicediscovery.IPrivateDnsNamespace;
  database: rds.DatabaseInstance;
  dbSecurityGroup: ec2.ISecurityGroup;
  lagunaSecurityGroup: ec2.ISecurityGroup;
  mediaBucket: s3.IBucket;
  ecr: EcrStack;
  imageTags: {
    whatsappAgent: string;
    cloudflared: string;
    alloy: string;
  };
}

export const MARKETING_DB = 'marketing';
export const MARKETING_SVC_ROLE = 'marketing_svc';
export const MARKETING_OWNER_ROLE = 'marketing_owner';

/** The agent refuses to boot on an unmigrated DB: run DbAdminStack's migrate task first. */
export class MarketingStack extends cdk.Stack {
  public readonly agentSecurityGroup: ec2.ISecurityGroup;

  constructor(scope: Construct, id: string, props: MarketingStackProps) {
    super(scope, id, props);

    const {
      projectName,
      vpc,
      cluster,
      namespace,
      database,
      dbSecurityGroup,
      lagunaSecurityGroup,
      mediaBucket,
      ecr,
      imageTags,
    } = props;

    const ctx = (key: string): string | undefined => {
      const v = this.node.tryGetContext(key);
      return v === undefined ? undefined : String(v);
    };
    const desiredCount = Number(ctx('whatsappAgentDesiredCount') ?? 1);
    // Off drops MEDIA_* env and S3 grants here and in -console; the bucket stays.
    const staffMediaEnabled = ctx('staffMedia') !== 'off';
    const staffVideoEnabled = staffMediaEnabled && ctx('staffVideo') !== 'off';
    const tunnelEnabled = ctx('whatsappAgentTunnel') !== 'off';
    const alloyEnabled = ctx('whatsappAgentAlloy') !== 'off';
    // Opt-out, not opt-in: a deploy that forgot an opt-in flag silently dropped Langfuse.
    const langfuseEnabled = alloyEnabled && ctx('whatsappAgentLangfuse') !== 'off';
    // The MCP URL and token come from the console; this stack only opens the port.
    const ordersEnabled = ctx('whatsappAgentOrders') !== 'off';
    const lagunaMcpPort = 8090;
    // Opt-in until TIKTOK_CLIENT_{KEY,SECRET} exist in both app secrets; cdk.json sets it.
    const tiktokEnabled = ctx('tiktok') === 'on';
    // develop is for a Meta TEST number only: it lets placeholder facts reach customers.
    const readiness = ctx('whatsappAgentReadiness') ?? 'serve';
    if (readiness !== 'serve' && readiness !== 'develop') {
      throw new Error(`whatsappAgentReadiness must be serve|develop, got "${readiness}"`);
    }
    const telemetryEnv = TELEMETRY_ENV;
    const serviceNamespace = 'marketing';

    // Every key referenced below must exist or the task fails to start. DB_PASSWORD
    // is marketing_svc's: the db-admin task sets the role from it.
    const appSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'WhatsappAgentAppSecret',
      `${projectName}/whatsapp-agent/app`,
    );
    // Separate from laguna/infra so neither task can read the other's tunnel token.
    const infraSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'WhatsappAgentInfraSecret',
      `${projectName}/whatsapp-agent/infra`,
    );
    const infra = (key: string) => ecs.Secret.fromSecretsManager(infraSecret, key);

    const alloySecrets: Record<string, ecs.Secret> = {
      GRAFANA_CLOUD_OTLP_ENDPOINT: infra('GRAFANA_CLOUD_OTLP_ENDPOINT'),
      GRAFANA_CLOUD_OTLP_USER: infra('GRAFANA_CLOUD_OTLP_USER'),
      GRAFANA_CLOUD_OTLP_TOKEN: infra('GRAFANA_CLOUD_OTLP_TOKEN'),
      ...(langfuseEnabled
        ? {
            LANGFUSE_PUBLIC_KEY: infra('LANGFUSE_PUBLIC_KEY'),
            LANGFUSE_SECRET_KEY: infra('LANGFUSE_SECRET_KEY'),
            LANGFUSE_OTLP_ENDPOINT: infra('LANGFUSE_OTLP_ENDPOINT'),
          }
        : {}),
    };

    // No password in the URL: pgx and lib/pq fill it from PGPASSWORD.
    const databaseUrl =
      `postgres://${MARKETING_SVC_ROLE}@${database.dbInstanceEndpointAddress}:` +
      `${database.dbInstanceEndpointPort}/${MARKETING_DB}?sslmode=require`;

    // By name, so fromEcr's pull grant stays out of -ecr and no export ties -ecr to this function.
    const videoConverterRepo = awsEcr.Repository.fromRepositoryName(
      this,
      'VideoConverterRepoRef',
      VIDEO_CONVERTER_REPO,
    );
    const videoConverterName = `${projectName}-video-converter`;
    const videoConverter = staffVideoEnabled
      ? new lambda.DockerImageFunction(this, 'VideoConverter', {
          functionName: videoConverterName,
          code: lambda.DockerImageCode.fromEcr(videoConverterRepo, {
            tagOrDigest: imageTags.whatsappAgent,
          }),
          architecture: lambda.Architecture.X86_64,
          memorySize: 3008,
          ephemeralStorageSize: cdk.Size.mebibytes(1024),
          timeout: cdk.Duration.seconds(360),
          // No reserved concurrency: the account limit is 50 and Lambda keeps 50 unreserved.
          environment: {
            MEDIA_S3_BUCKET: mediaBucket.bucketName,
            MEDIA_S3_REGION: this.region,
          },
          logGroup: new logs.LogGroup(this, 'VideoConverterLogs', {
            logGroupName: `/aws/lambda/${videoConverterName}`,
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          }),
        })
      : undefined;

    const agent = new EcsService(this, 'WhatsappAgent', {
      vpc,
      cluster,
      namespace,
      serviceName: 'whatsapp-agent',
      containerImage: ecs.ContainerImage.fromEcrRepository(
        ecr.whatsappAgent,
        imageTags.whatsappAgent,
      ),
      containerPort: 8080,
      cpu: 256,
      memory: 512,
      desiredCount,
      cloudflareTunnelTokenSecret: tunnelEnabled ? infra('CF_TUNNEL_TOKEN') : undefined,
      cloudflaredImage: ecs.ContainerImage.fromRegistry(
        `cloudflare/cloudflared:${imageTags.cloudflared}`,
      ),
      alloyImage: alloyEnabled
        ? ecs.ContainerImage.fromRegistry(`grafana/alloy:${imageTags.alloy}`)
        : undefined,
      alloyConfig: alloyEnabled ? otlpForwardAlloyConfig({ langfuse: langfuseEnabled }) : undefined,
      alloySecrets: alloyEnabled ? alloySecrets : undefined,
      // Distroless: the binary probes its own /healthz (not /readyz, which fails on a
      // Postgres blip and would have ECS replace a task that recovers by itself).
      healthCheckCommand: ['/app/whatsapp-agent', 'healthcheck'],
      // Safe only with the health check above: Cloud Map turns healthy through it,
      // or the deploy hangs.
      cloudMap: true,
      environment: {
        PORT: '8080',
        DATABASE_URL: databaseUrl,
        ASSISTANT_READINESS: readiness,
        LOG_LEVEL: 'info',
        // Customer message text never reaches a telemetry backend.
        TELEMETRY_CONTENT: 'none',
        OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'false',
        OTEL_SERVICE_NAME: 'whatsapp-agent',
        OTEL_RESOURCE_ATTRIBUTES:
          `deployment.environment.name=${telemetryEnv},service.namespace=${serviceNamespace},` +
          `service.version=${imageTags.whatsappAgent}`,
        // Unset means no telemetry at all in this app, so it follows the sidecar.
        ...(alloyEnabled ? { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' } : {}),
        // MEDIA_VIDEO=off keeps ffmpeg out of this 256/512 task. Needs a release that
        // honors it: on v0.0.29 the bucket alone turns in-task video conversion on.
        ...(staffMediaEnabled
          ? {
              MEDIA_S3_BUCKET: mediaBucket.bucketName,
              MEDIA_S3_REGION: this.region,
              ...(videoConverter
                ? {
                    MEDIA_CONVERTER: 'lambda',
                    MEDIA_CONVERTER_FUNCTION: videoConverter.functionName,
                  }
                : { MEDIA_VIDEO: 'off' }),
            }
          : {}),
      },
      secrets: {
        ANTHROPIC_API_KEY: ecs.Secret.fromSecretsManager(appSecret, 'ANTHROPIC_API_KEY'),
        TRANSCRIBE_API_KEY: ecs.Secret.fromSecretsManager(appSecret, 'TRANSCRIBE_API_KEY'),
        TRANSCRIBE_API_BASE: ecs.Secret.fromSecretsManager(appSecret, 'TRANSCRIBE_API_BASE'),
        TRANSCRIBE_MODEL: ecs.Secret.fromSecretsManager(appSecret, 'TRANSCRIBE_MODEL'),
        // Never rotate: phoneless contacts' conversation ids are hashed with it.
        CONTACT_ID_KEY: ecs.Secret.fromSecretsManager(appSecret, 'CONTACT_ID_KEY'),
        PGPASSWORD: ecs.Secret.fromSecretsManager(appSecret, 'DB_PASSWORD'),
        // Comma-separated while a key is being rotated out.
        SECRETS_PRIVATE_KEY: ecs.Secret.fromSecretsManager(appSecret, 'SECRETS_PRIVATE_KEY'),
        // Optional to the app (it falls back to its own model and to the public
        // contact), but once named here the keys must exist in the secret.
        CLAUDE_MODEL: ecs.Secret.fromSecretsManager(appSecret, 'CLAUDE_MODEL'),
        CLAUDE_EFFORT: ecs.Secret.fromSecretsManager(appSecret, 'CLAUDE_EFFORT'),
        STAFF_WHATSAPP_LAGUNA_ESCONDIDA: ecs.Secret.fromSecretsManager(
          appSecret,
          'STAFF_WHATSAPP_LAGUNA_ESCONDIDA',
        ),
        WEBPUSH_VAPID_PRIVATE_KEY: ecs.Secret.fromSecretsManager(
          appSecret,
          'WEBPUSH_VAPID_PRIVATE_KEY',
        ),
        WEBPUSH_VAPID_PUBLIC_KEY: ecs.Secret.fromSecretsManager(
          appSecret,
          'WEBPUSH_VAPID_PUBLIC_KEY',
        ),
        WEBPUSH_SUBJECT: ecs.Secret.fromSecretsManager(appSecret, 'WEBPUSH_SUBJECT'),
        // Not secret, but kept out of this public repo.
        CONSOLE_BASE_URL: ecs.Secret.fromSecretsManager(appSecret, 'CONSOLE_BASE_URL'),
        ...(tiktokEnabled
          ? {
              TIKTOK_CLIENT_KEY: ecs.Secret.fromSecretsManager(appSecret, 'TIKTOK_CLIENT_KEY'),
              TIKTOK_CLIENT_SECRET: ecs.Secret.fromSecretsManager(
                appSecret,
                'TIKTOK_CLIENT_SECRET',
              ),
            }
          : {}),
      },
    });

    this.agentSecurityGroup = agent.securityGroup;

    const dbSgLocal = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'DbSgImport',
      dbSecurityGroup.securityGroupId,
      { allowAllOutbound: false, mutable: true },
    );
    dbSgLocal.addIngressRule(
      agent.securityGroup,
      ec2.Port.tcp(5432),
      // SG rule descriptions reject '>'.
      'whatsapp-agent to postgres',
    );

    // Standalone rule via a re-imported handle, never inline: CloudFormation treats
    // inline rules as authoritative and would strip ConsoleStack's 8080 rule.
    if (ctx('lagunaMarketingEvents') !== 'off') {
      const agentSgLocal = ec2.SecurityGroup.fromSecurityGroupId(
        this,
        'AgentSgImport',
        agent.securityGroup.securityGroupId,
        { allowAllOutbound: false, mutable: true },
      );
      agentSgLocal.addIngressRule(
        ec2.Peer.securityGroupId(lagunaSecurityGroup.securityGroupId),
        ec2.Port.tcp(8080),
        'laguna to whatsapp-agent backend events',
      );
    }

    if (ordersEnabled) {
      const lagunaSgLocal = ec2.SecurityGroup.fromSecurityGroupId(
        this,
        'LagunaSgImport',
        lagunaSecurityGroup.securityGroupId,
        { allowAllOutbound: false, mutable: true },
      );
      lagunaSgLocal.addIngressRule(
        agent.securityGroup,
        ec2.Port.tcp(lagunaMcpPort),
        'whatsapp-agent to laguna customer MCP',
      );
    }

    if (staffMediaEnabled) {
      // Explicit statements, not bucket.grant* (too broad). ListBucket turns a
      // missing upload into 404 rather than 403.
      const role = agent.taskDefinition.taskRole;
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:DeleteObject'],
          resources: [mediaBucket.arnForObjects('uploads/*')],
        }),
      );
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['s3:PutObject', 's3:GetObject', 's3:DeleteObject'],
          resources: [mediaBucket.arnForObjects('outbound/*')],
        }),
      );
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['s3:PutObject', 's3:GetObject'],
          resources: [mediaBucket.arnForObjects('library/*')],
        }),
      );
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['s3:PutObject', 's3:DeleteObject'],
          resources: [mediaBucket.arnForObjects('received/*')],
        }),
      );
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['s3:ListBucket'],
          resources: [mediaBucket.bucketArn],
          conditions: { StringLike: { 's3:prefix': ['uploads/*', 'outbound/*', 'library/*'] } },
        }),
      );
    }

    if (videoConverter) {
      videoConverter.grantInvoke(agent.taskDefinition.taskRole);
      videoConverter.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['s3:GetObject'],
          resources: [mediaBucket.arnForObjects('uploads/*')],
        }),
      );
      videoConverter.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['s3:PutObject'],
          resources: [
            mediaBucket.arnForObjects('outbound/*'),
            mediaBucket.arnForObjects('library/*'),
          ],
        }),
      );
      videoConverter.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['s3:ListBucket'],
          resources: [mediaBucket.bucketArn],
          conditions: { StringLike: { 's3:prefix': ['uploads/*'] } },
        }),
      );
    }
  }
}
