import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { Construct } from 'constructs';
import { EcsService } from '../constructs/ecs-service';
import { EcrStack } from './ecr-stack';

const LAGUNA_ORGANIZATION_ID = 'bb0cad3e-be13-4bad-9a37-bba9525bfece';
// The cloud id an edge box derives by default (backend config.CloudNodeIDFor);
// changing it makes the box's sync_state go stale.
const LAGUNA_CLOUD_NODE_ID = '45598059-e12e-530c-86b6-758477c4423d';
const LAGUNA_PUBLIC_API_URL = 'https://api.laguna-escondida.com';
const LAGUNA_PUBLIC_APP_URL = 'https://pos.kuentapos.com';
const LAGUNA_GOOGLE_CLIENT_ID = '2394278032-irsvfupi22nd0mtcn0ae4nc903ccfl4n.apps.googleusercontent.com';

export interface ServicesStackProps extends cdk.StackProps {
  projectName: string;
  vpc: ec2.IVpc;
  cluster: ecs.ICluster;
  namespace: servicediscovery.IPrivateDnsNamespace;
  database: rds.DatabaseInstance;
  dbSecurityGroup: ec2.ISecurityGroup;
  ecr: EcrStack;
  assetsBucket: s3.IBucket;
  imageTags: {
    laguna: string;
    cloudflared: string;
    alloy: string;
  };
}

export class ServicesStack extends cdk.Stack {
  /** laguna's task SG; consumers re-import it to add their own ingress. */
  public readonly lagunaSecurityGroup: ec2.ISecurityGroup;

  constructor(scope: Construct, id: string, props: ServicesStackProps) {
    super(scope, id, props);

    const {
      projectName,
      vpc,
      cluster,
      namespace,
      database,
      dbSecurityGroup,
      ecr,
      assetsBucket,
      imageTags,
    } = props;

    const lagunaDesiredCount = Number(
      this.node.tryGetContext('lagunaDesiredCount') ?? 1,
    );

    // Re-imported so the ingress rule lands in this stack (avoids a data <-> services cycle).
    const dbSgLocal = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'DbSgImport',
      dbSecurityGroup.securityGroupId,
      { allowAllOutbound: false, mutable: true },
    );

    const dbAddress = database.dbInstanceEndpointAddress;
    const dbPort = database.dbInstanceEndpointPort;

    // The task can read this whole secret: never put deploy-time credentials
    // (e.g. a DNS-editing Cloudflare API token) in it.
    const lagunaInfraSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'LagunaInfraSecret',
      `${projectName}/laguna/infra`,
    );
    const tunnelEnabled = this.node.tryGetContext('lagunaTunnel') !== 'off';
    const cfTunnelTokenSecret = tunnelEnabled
      ? ecs.Secret.fromSecretsManager(lagunaInfraSecret, 'CF_TUNNEL_TOKEN')
      : undefined;

    // Every key referenced from laguna/infra must exist before deploy: ECS injects
    // all secrets at task start, even for the non-essential Alloy sidecar.
    const alloyEnabled = this.node.tryGetContext('lagunaAlloy') !== 'off';
    const pgMonitorEnabled = alloyEnabled && this.node.tryGetContext('lagunaPgMonitor') !== 'off';
    const alloyDir = path.join(__dirname, '..', '..', 'observability', 'alloy');
    const alloyConfig =
      fs.readFileSync(path.join(alloyDir, 'ecs-cloud.alloy'), 'utf8') +
      (pgMonitorEnabled ? '\n' + fs.readFileSync(path.join(alloyDir, 'ecs-cloud-postgres.alloy'), 'utf8') : '');
    const alloySecrets = alloyEnabled
      ? {
          GRAFANA_CLOUD_OTLP_ENDPOINT: ecs.Secret.fromSecretsManager(lagunaInfraSecret, 'GRAFANA_CLOUD_OTLP_ENDPOINT'),
          GRAFANA_CLOUD_OTLP_USER: ecs.Secret.fromSecretsManager(lagunaInfraSecret, 'GRAFANA_CLOUD_OTLP_USER'),
          GRAFANA_CLOUD_OTLP_TOKEN: ecs.Secret.fromSecretsManager(lagunaInfraSecret, 'GRAFANA_CLOUD_OTLP_TOKEN'),
          ...(pgMonitorEnabled
            ? { PG_MONITOR_DSN: ecs.Secret.fromSecretsManager(lagunaInfraSecret, 'PG_MONITOR_DSN') }
            : {}),
        }
      : undefined;

    // Off also drops the agent's 8080 ingress in MarketingStack.
    const marketingEventsEnabled = this.node.tryGetContext('lagunaMarketingEvents') !== 'off';

    // Defaults to 'dev' so the offline test harness (no context) still synths.
    const deployEnv = String(this.node.tryGetContext('env') ?? 'dev');

    // Every key referenced below MUST exist in this secret or the task fails to start.
    const lagunaAppSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'LagunaAppSecret',
      `${projectName}/laguna/app`,
    );

    // Raw PEM, not JSON.
    const lagunaCfSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'LagunaCfSecret',
      `${projectName}/laguna/cloudfront`,
    );

    const laguna = new EcsService(this, 'Laguna', {
      vpc,
      cluster,
      namespace,
      serviceName: 'laguna',
      containerImage: ecs.ContainerImage.fromEcrRepository(ecr.laguna, imageTags.laguna),
      containerPort: 8080,
      cpu: 256,
      memory: 512,
      desiredCount: lagunaDesiredCount,
      cloudflareTunnelTokenSecret: cfTunnelTokenSecret,
      cloudflaredImage: ecs.ContainerImage.fromRegistry(
        `cloudflare/cloudflared:${imageTags.cloudflared}`,
      ),
      alloyImage: alloyEnabled
        ? ecs.ContainerImage.fromRegistry(`grafana/alloy:${imageTags.alloy}`)
        : undefined,
      alloyConfig: alloyEnabled ? alloyConfig : undefined,
      alloySecrets,
      healthCheckPath: '/api/health',
      environment: {
        // The Go server panics if PORT is unset; keep it equal to containerPort.
        PORT: '8080',
        APP_MODE: 'cloud',
        DB_HOST: dbAddress,
        DB_PORT: dbPort,
        DB_NAME: 'laguna_escondida',
        // RDS Postgres 16 defaults rds.force_ssl=1, so plaintext is refused.
        DB_SSLMODE: 'require',
        CDN_KEY_PAIR_ID: 'K12A0TYQP3OGH7',
        OBSERVABILITY_ENABLED: alloyEnabled ? 'true' : 'false',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4317',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
        OTEL_SERVICE_NAME: 'laguna',
        SERVICE_VERSION: imageTags.laguna,
        ENVIRONMENT: deployEnv,
        // Separate port so /metrics is never exposed via the tunnel.
        METRICS_PORT: '9090',
        // Edge telemetry relay. Gated on Alloy: without it every edge POST would 502
        // and the boxes spin on retry. Unsetting it is the rollback switch.
        ...(alloyEnabled
          ? {
              TELEMETRY_FORWARD_URL: 'http://127.0.0.1:4319',
              TELEMETRY_TENANT_ID: LAGUNA_ORGANIZATION_ID,
            }
          : {}),
        // Never set ORGANIZATION_ID: in multi-tenant cloud mode it's a boot error.
        NODE_ID: LAGUNA_CLOUD_NODE_ID,
        // Handed to edge boxes at enrollment and kept by them: the tunnel domain,
        // never an AWS hostname. Host only, no path.
        PUBLIC_API_URL: LAGUNA_PUBLIC_API_URL,
        PUBLIC_APP_URL: LAGUNA_PUBLIC_APP_URL,
        // 'false' closes self-serve signup without a new image.
        SIGNUP_ENABLED: 'true',
        // Must equal the NEXT_PUBLIC_GOOGLE_CLIENT_ID laguna-web was built with (token audience).
        GOOGLE_CLIENT_ID: LAGUNA_GOOGLE_CLIENT_ID,
        // Host only (the backend appends the path). Signing secrets are per-org
        // integrations sealed in the DB, so no MARKETING_APP_EVENTS_SECRET_* env.
        ...(marketingEventsEnabled
          ? { MARKETING_APP_EVENTS_URL: `http://whatsapp-agent.${namespace.namespaceName}:8080` }
          : {}),
      },
      secrets: {
        // App-scoped role `laguna_app`, never the shared master `dbadmin`.
        DB_USER: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'DB_USER'),
        DB_PASSWORD: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'DB_PASSWORD'),
        // config.NewConfig(): any empty value is a fatal boot error.
        JWT_SECRET: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'JWT_SECRET'),
        ADMIN_API_KEY: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'ADMIN_API_KEY'),
        ELECTRONIC_INVOICE_URL: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'ELECTRONIC_INVOICE_URL'),
        ELECTRONIC_INVOICE_USER: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'ELECTRONIC_INVOICE_USER'),
        ELECTRONIC_INVOICE_PASSWORD: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'ELECTRONIC_INVOICE_PASSWORD'),
        STORAGE_BUCKET: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'STORAGE_BUCKET'),
        STORAGE_REGION: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'STORAGE_REGION'),
        CDN_URL: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'CDN_URL'),
        NODE_SYNC_KEY: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'NODE_SYNC_KEY'),
        // AES-256 sealing keys: losing or rotating one makes its sealed data unreadable.
        INTEGRATION_SECRETS_KEY: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'INTEGRATION_SECRETS_KEY'),
        NOTIFICATION_SECRETS_KEY: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'NOTIFICATION_SECRETS_KEY'),
        CDN_PRIVATE_KEY: ecs.Secret.fromSecretsManager(lagunaCfSecret),
      },
    });

    // The task has a public IP, so the SG is the boundary for :8090: MarketingStack
    // opens it to the agent's SG only, and every /mcp call needs an `lgk_` key.
    const mcpEnabled = this.node.tryGetContext('lagunaMcp') !== 'off';
    if (mcpEnabled) {
      laguna.taskDefinition.addContainer('mcp-customer', {
        image: ecs.ContainerImage.fromEcrRepository(ecr.laguna, imageTags.laguna),
        command: ['./mcp-server'],
        essential: false,
        memoryLimitMiB: 128,
        portMappings: [{ containerPort: 8090 }],
        environment: {
          MCP_TOOLSET: 'customer',
          MCP_ADDR: ':8090',
          LAGUNA_API_URL: 'http://127.0.0.1:8080',
        },
        logging: ecs.LogDrivers.awsLogs({
          logGroup: laguna.logGroup,
          streamPrefix: 'mcp-customer',
        }),
        // Alpine runtime: busybox wget, no curl.
        healthCheck: {
          command: ['CMD-SHELL', 'wget --no-verbose --tries=1 --spider http://localhost:8090/health || exit 1'],
          interval: cdk.Duration.seconds(30),
          timeout: cdk.Duration.seconds(5),
          retries: 3,
          startPeriod: cdk.Duration.seconds(30),
        },
      });
    }
    this.lagunaSecurityGroup = laguna.securityGroup;

    assetsBucket.grantReadWrite(laguna.taskDefinition.taskRole);
    // No task-role grant on the CloudFront key: it's injected via the execution role,
    // so sidecars can't fetch the signing key.

    dbSgLocal.addIngressRule(
      laguna.securityGroup,
      ec2.Port.tcp(5432),
      // SG rule descriptions reject '>'.
      `${laguna.node.id} to postgres`,
    );
  }
}
