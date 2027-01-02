import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { Construct } from 'constructs';
import { otlpForwardAlloyConfig, TELEMETRY_ENV } from '../alloy-config';
import { CONSOLE_PUBLIC_URL } from '../console-origin';
import { EcsService } from '../constructs/ecs-service';
import { EcrStack } from './ecr-stack';
import { MARKETING_DB } from './marketing-stack';

export interface ConsoleStackProps extends cdk.StackProps {
  projectName: string;
  vpc: ec2.IVpc;
  cluster: ecs.ICluster;
  namespace: servicediscovery.IPrivateDnsNamespace;
  database: rds.DatabaseInstance;
  dbSecurityGroup: ec2.ISecurityGroup;
  agentSecurityGroup: ec2.ISecurityGroup;
  mediaBucket: s3.IBucket;
  ecr: EcrStack;
  imageTags: {
    consoleApi: string;
    cloudflared: string;
    alloy: string;
  };
}

/** Holds marketing_console, the app's grant holder. */
export const MARKETING_CONSOLE_SVC_ROLE = 'marketing_console_svc';

/**
 * `/internal/provision` must be blocked at the Cloudflare edge (WAF rule); provision
 * over an SSM port-forward. The task SG takes no inbound traffic.
 */
export class ConsoleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ConsoleStackProps) {
    super(scope, id, props);

    const {
      projectName,
      vpc,
      cluster,
      namespace,
      database,
      dbSecurityGroup,
      agentSecurityGroup,
      mediaBucket,
      ecr,
      imageTags,
    } = props;

    const ctx = (key: string): string | undefined => {
      const v = this.node.tryGetContext(key);
      return v === undefined ? undefined : String(v);
    };
    const desiredCount = Number(ctx('consoleDesiredCount') ?? 1);
    const tunnelEnabled = ctx('consoleTunnel') !== 'off';
    const agentApiEnabled = ctx('consoleAgentApi') !== 'off';
    // On requires CONSOLE_GOOGLE_CLIENT_{ID,SECRET} in the app secret before deploy.
    const googleEnabled = ctx('consoleGoogle') !== 'off';
    const alloyEnabled = ctx('consoleAlloy') !== 'off';
    // Off drops MEDIA_* env and S3 grants (uploads answer 503); the bucket stays.
    const staffMediaEnabled = ctx('staffMedia') !== 'off';
    const staffVideoEnabled = staffMediaEnabled && ctx('staffVideo') !== 'off';
    // Off drops VIDEO_R2_*: Video Studio's media answers 503 and its records keep working.
    const videoMediaEnabled = ctx('videoMedia') !== 'off';
    // Opt-in until TIKTOK_CLIENT_{KEY,SECRET} exist in both app secrets; cdk.json sets it.
    const tiktokEnabled = ctx('tiktok') === 'on';
    const agentPort = 8080;
    const port = 8090;

    // Every key referenced below must exist or the task fails to start. DB_PASSWORD
    // is marketing_console_svc's: the db-admin task sets the role from it.
    const appSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'ConsoleApiAppSecret',
      `${projectName}/console-api/app`,
    );
    // Own secret so no other task can read this tunnel token. Keys for enabled
    // sidecars must exist before deploy: ECS injects them all at task start.
    const infraSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'ConsoleApiInfraSecret',
      `${projectName}/console-api/infra`,
    );

    const databaseUrl =
      `postgres://${MARKETING_CONSOLE_SVC_ROLE}@${database.dbInstanceEndpointAddress}:` +
      `${database.dbInstanceEndpointPort}/${MARKETING_DB}?sslmode=require`;

    const console = new EcsService(this, 'ConsoleApi', {
      vpc,
      cluster,
      namespace,
      serviceName: 'console-api',
      containerImage: ecs.ContainerImage.fromEcrRepository(ecr.consoleApi, imageTags.consoleApi),
      containerPort: port,
      cpu: 256,
      memory: 512,
      desiredCount,
      cloudflareTunnelTokenSecret: tunnelEnabled
        ? ecs.Secret.fromSecretsManager(infraSecret, 'CF_TUNNEL_TOKEN')
        : undefined,
      cloudflaredImage: ecs.ContainerImage.fromRegistry(
        `cloudflare/cloudflared:${imageTags.cloudflared}`,
      ),
      alloyImage: alloyEnabled
        ? ecs.ContainerImage.fromRegistry(`grafana/alloy:${imageTags.alloy}`)
        : undefined,
      alloyConfig: alloyEnabled ? otlpForwardAlloyConfig({ langfuse: false }) : undefined,
      alloySecrets: alloyEnabled
        ? Object.fromEntries(
            ['GRAFANA_CLOUD_OTLP_ENDPOINT', 'GRAFANA_CLOUD_OTLP_USER', 'GRAFANA_CLOUD_OTLP_TOKEN'].map(
              (key) => [key, ecs.Secret.fromSecretsManager(infraSecret, key)],
            ),
          )
        : undefined,
      // Distroless image: the binary probes its own /healthz.
      healthCheckCommand: ['/app/console-api', 'healthcheck'],
      // Reached only through the tunnel; nothing resolves it inside the VPC.
      cloudMap: false,
      environment: {
        PORT: String(port),
        DATABASE_URL: databaseUrl,
        LOG_LEVEL: 'info',
        // In-VPC tool servers (laguna's MCP) are plain http; the far-end SG admits only the agent.
        CONSOLE_ALLOW_HTTP_TOOLS: 'true',
        // Every connection comes from cloudflared on loopback; trusting the header is
        // safe because the SG takes no inbound.
        ...(tunnelEnabled ? { CONSOLE_CLIENT_IP_HEADER: 'CF-Connecting-IP' } : {}),
        ...(agentApiEnabled
          ? { AGENT_INTERNAL_URL: `http://whatsapp-agent.${namespace.namespaceName}:${agentPort}` }
          : {}),
        // Redirect URIs must be exactly <it>/api/auth/google/callback at Google and
        // <it>/tiktok/callback/ (with the final slash) at TikTok.
        ...(googleEnabled || tiktokEnabled ? { CONSOLE_PUBLIC_URL: CONSOLE_PUBLIC_URL } : {}),
        ...(tiktokEnabled
          ? {
              TIKTOK_API_BASE: 'https://business-api.tiktok.com/open_api/v1.3',
              TIKTOK_AUTHORIZE_URL: 'https://www.tiktok.com/v2/auth/authorize',
            }
          : {}),
        ...(staffMediaEnabled
          ? {
              MEDIA_S3_BUCKET: mediaBucket.bucketName,
              MEDIA_S3_REGION: this.region,
              ...(staffVideoEnabled ? {} : { MEDIA_VIDEO: 'off' }),
            }
          : {}),
        ...(alloyEnabled
          ? {
              OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
              OTEL_SERVICE_NAME: 'console-api',
              ENVIRONMENT: TELEMETRY_ENV,
              SERVICE_VERSION: imageTags.consoleApi,
            }
          : {}),
      },
      secrets: {
        PGPASSWORD: ecs.Secret.fromSecretsManager(appSecret, 'DB_PASSWORD'),
        CONSOLE_PROVISION_TOKEN: ecs.Secret.fromSecretsManager(
          appSecret,
          'CONSOLE_PROVISION_TOKEN',
        ),
        // Only whatsapp-agent holds the private half: the console can't read sealed values back.
        SECRETS_PUBLIC_KEY: ecs.Secret.fromSecretsManager(appSecret, 'SECRETS_PUBLIC_KEY'),
        // The agent's public origin; not secret, but kept out of this public repo.
        WHATSAPP_WEBHOOK_BASE_URL: ecs.Secret.fromSecretsManager(
          appSecret,
          'WHATSAPP_WEBHOOK_BASE_URL',
        ),
        // Must equal the agent's WEBPUSH_VAPID_PUBLIC_KEY.
        CONSOLE_PUSH_PUBLIC_KEY: ecs.Secret.fromSecretsManager(
          appSecret,
          'CONSOLE_PUSH_PUBLIC_KEY',
        ),
        ...(googleEnabled
          ? {
              CONSOLE_GOOGLE_CLIENT_ID: ecs.Secret.fromSecretsManager(
                appSecret,
                'CONSOLE_GOOGLE_CLIENT_ID',
              ),
              CONSOLE_GOOGLE_CLIENT_SECRET: ecs.Secret.fromSecretsManager(
                appSecret,
                'CONSOLE_GOOGLE_CLIENT_SECRET',
              ),
            }
          : {}),
        ...(tiktokEnabled
          ? {
              TIKTOK_CLIENT_KEY: ecs.Secret.fromSecretsManager(appSecret, 'TIKTOK_CLIENT_KEY'),
              TIKTOK_CLIENT_SECRET: ecs.Secret.fromSecretsManager(
                appSecret,
                'TIKTOK_CLIENT_SECRET',
              ),
            }
          : {}),
        // All four or none (a partial set fails at boot), all prod_ or all test_.
        ...Object.fromEntries(
          [
            'CONSOLE_WOMPI_PUBLIC_KEY',
            'CONSOLE_WOMPI_PRIVATE_KEY',
            'CONSOLE_WOMPI_INTEGRITY_SECRET',
            'CONSOLE_WOMPI_EVENTS_SECRET',
          ].map((key) => [key, ecs.Secret.fromSecretsManager(appSecret, key)]),
        ),
        // All four or none: a partial set fails at boot.
        ...(videoMediaEnabled
          ? Object.fromEntries(
              [
                'VIDEO_R2_ACCOUNT_ID',
                'VIDEO_R2_ACCESS_KEY_ID',
                'VIDEO_R2_SECRET_ACCESS_KEY',
                'VIDEO_R2_BUCKET',
              ].map((key) => [key, ecs.Secret.fromSecretsManager(appSecret, key)]),
            )
          : {}),
      },
    });

    if (staffMediaEnabled) {
      // Explicit statements, not bucket.grant* (too broad). ListBucket turns a missing
      // key (removed by retention) into 404 rather than 403.
      const role = console.taskDefinition.taskRole;
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['s3:PutObject'],
          resources: [mediaBucket.arnForObjects('uploads/*')],
        }),
      );
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['s3:GetObject'],
          resources: [mediaBucket.arnForObjects('outbound/*')],
        }),
      );
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:DeleteObject'],
          resources: [mediaBucket.arnForObjects('library/*')],
        }),
      );
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['s3:GetObject'],
          resources: [mediaBucket.arnForObjects('received/*')],
        }),
      );
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['s3:ListBucket'],
          resources: [mediaBucket.bucketArn],
          conditions: { StringLike: { 's3:prefix': ['outbound/*', 'library/*', 'received/*'] } },
        }),
      );
    }

    const dbSgLocal = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'DbSgImport',
      dbSecurityGroup.securityGroupId,
      { allowAllOutbound: false, mutable: true },
    );
    dbSgLocal.addIngressRule(console.securityGroup, ec2.Port.tcp(5432), 'console-api to postgres');

    if (agentApiEnabled) {
      const agentSgLocal = ec2.SecurityGroup.fromSecurityGroupId(
        this,
        'AgentSgImport',
        agentSecurityGroup.securityGroupId,
        { allowAllOutbound: false, mutable: true },
      );
      agentSgLocal.addIngressRule(
        console.securityGroup,
        ec2.Port.tcp(agentPort),
        'console-api to whatsapp-agent internal API',
      );
    }
  }
}
