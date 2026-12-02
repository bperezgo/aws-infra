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

// Laguna's organization (backend migration 33). Not secret.
const LAGUNA_ORGANIZATION_ID = 'bb0cad3e-be13-4bad-9a37-bba9525bfece';
// uuid5(NAMESPACE_URL, "laguna-escondida/node/<LAGUNA_ORGANIZATION_ID>/cloud"): the
// cloud id an edge box derives by default (backend config.CloudNodeIDFor).
const LAGUNA_CLOUD_NODE_ID = '45598059-e12e-530c-86b6-758477c4423d';
// laguna's public hostname (Cloudflare tunnel → localhost:8080).
const LAGUNA_PUBLIC_API_URL = 'https://api.laguna-escondida.com';
// laguna-web's public origin (the -web stack's tunnel).
const LAGUNA_PUBLIC_APP_URL = 'https://pos.kuentapos.com';
// Google OAuth client for self-serve signup (backend repo var NEXT_PUBLIC_GOOGLE_CLIENT_ID).
const LAGUNA_GOOGLE_CLIENT_ID = '2394278032-irsvfupi22nd0mtcn0ae4nc903ccfl4n.apps.googleusercontent.com';

export interface ServicesStackProps extends cdk.StackProps {
  projectName: string;
  vpc: ec2.IVpc;
  cluster: ecs.ICluster;
  namespace: servicediscovery.IPrivateDnsNamespace;
  database: rds.DatabaseInstance;
  dbSecurityGroup: ec2.ISecurityGroup;
  /**
   * Stack owning all ECR repos. ServicesStack reads `ecr.laguna`, `ecr.aiAgents`,
   * etc. directly — add a repo to EcrStack and it's available here, no prop wiring.
   * Lifecycle decoupled: destroy services, images survive.
   */
  ecr: EcrStack;
  assetsBucket: s3.IBucket;
  /**
   * Container image tags, sourced from image-tags.json at repo root.
   * Bump the file and redeploy to roll a service.
   */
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

    // Release-driven deploys: image at imageTags.laguna must exist in ECR
    // before `cdk deploy` runs. Override to 0 if you need to scale down:
    //   cdk deploy -c lagunaDesiredCount=0
    const lagunaDesiredCount = Number(
      this.node.tryGetContext('lagunaDesiredCount') ?? 1,
    );

    // Re-import DB SG by ID so ingress rules added below land in this
    // (services) stack, not the data stack. Avoids data <-> services cycle.
    const dbSgLocal = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'DbSgImport',
      dbSecurityGroup.securityGroupId,
      { allowAllOutbound: false, mutable: true },
    );

    const dbAddress = database.dbInstanceEndpointAddress;
    const dbPort = database.dbInstanceEndpointPort;

    // Infra/platform secrets the laguna RUNTIME reads — one JSON secret, billed per
    // secret not per key, so add keys instead of new secrets. IAM grants access to
    // the whole secret, so ONLY put values the task itself may read here (tunnel
    // token, future sidecar/agent creds). Deploy-time/provisioning credentials
    // (e.g. a Cloudflare *API* token that can edit DNS) must NOT live here — keep
    // those in a separate secret no task ever reads. Create it once:
    //   aws secretsmanager create-secret --name <projectName>/laguna/infra \
    //     --region us-east-1 --secret-string '{"CF_TUNNEL_TOKEN":"<token>"}'
    // The sidecar reads CF_TUNNEL_TOKEN as TUNNEL_TOKEN. Skip the tunnel for a
    // VPC-only boot test with: cdk deploy bryan-dev-services -c lagunaTunnel=off
    const lagunaInfraSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'LagunaInfraSecret',
      `${projectName}/laguna/infra`,
    );
    const tunnelEnabled = this.node.tryGetContext('lagunaTunnel') !== 'off';
    const cfTunnelTokenSecret = tunnelEnabled
      ? ecs.Secret.fromSecretsManager(lagunaInfraSecret, 'CF_TUNNEL_TOKEN')
      : undefined;

    // --- Observability: Grafana Alloy sidecar (Phase 1) ---
    // The Alloy sidecar ships the app's logs/metrics/traces to Grafana Cloud. Its
    // config is a non-secret HCL file kept in the repo; the Grafana Cloud creds
    // (OTLP gateway endpoint, instance ID, access-policy token) are three keys in
    // the SAME laguna/infra secret as the tunnel token — add them there before
    // deploy or the task fails to start. Only the token is truly sensitive, but
    // all three are injected as secrets to keep it one place. The app never holds
    // these — only Alloy does. Skip the sidecar for a boot test with:
    //   cdk deploy bryan-dev-services -c lagunaAlloy=off
    const alloyEnabled = this.node.tryGetContext('lagunaAlloy') !== 'off';
    // Postgres monitoring (grafana-ops-baseline): Alloy's built-in postgres
    // exporter reads the shared RDS stats as `pg_monitor_ro`. Its DSN is a fourth
    // key in laguna/infra, PG_MONITOR_DSN — ECS injects every secret at task
    // start, so the key MUST exist before deploy or the whole task fails to start
    // (even though Alloy is non-essential). Skip with -c lagunaPgMonitor=off.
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

    // deployment.environment for telemetry resource attrs. Read from cdk.json
    // context (`env`), the same value bin/app.ts validates; defaults to 'dev' so
    // the offline test harness (which sets no context) still synths.
    // Off drops the events URL here and the agent's 8080 ingress in MarketingStack.
    const marketingEventsEnabled = this.node.tryGetContext('lagunaMarketingEvents') !== 'off';

    const deployEnv = String(this.node.tryGetContext('env') ?? 'dev');

    // App-level config (invoice provider, JWT, admin key, object-storage creds,
    // org id) lives in one JSON secret created out-of-band — never in the template:
    //   aws secretsmanager create-secret --name <projectName>/laguna/app \
    //     --secret-string '{"JWT_SECRET":"...","ADMIN_API_KEY":"...", ...}'
    // Imported by name (not ARN) so rotating the values never produces a stack diff.
    // Every key referenced below MUST exist in that secret or the task fails to start.
    const lagunaAppSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'LagunaAppSecret',
      `${projectName}/laguna/app`,
    );

    // CloudFront private key for signing asset URLs — stored as raw PEM (not JSON).
    const lagunaCfSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'LagunaCfSecret',
      `${projectName}/laguna/cloudfront`,
    );

    // --- Laguna Escondida ---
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
      // Pinned sidecar tag from image-tags.json — avoids `latest` re-pulling a
      // new cloudflared on every task placement (spot reclaim, scale, restart).
      cloudflaredImage: ecs.ContainerImage.fromRegistry(
        `cloudflare/cloudflared:${imageTags.cloudflared}`,
      ),
      // Telemetry sidecar — pinned grafana/alloy tag from image-tags.json (pulled
      // from Docker Hub, same as cloudflared). Config + creds wired above.
      alloyImage: alloyEnabled
        ? ecs.ContainerImage.fromRegistry(`grafana/alloy:${imageTags.alloy}`)
        : undefined,
      alloyConfig: alloyEnabled ? alloyConfig : undefined,
      alloySecrets,
      // App serves /api/health (not /health); the construct health check hits this.
      healthCheckPath: '/api/health',
      environment: {
        // The Go server panics if PORT is unset; keep it equal to containerPort.
        PORT: '8080',
        // cloud = sync-aggregate mode (vs. 'edge' restaurant node). See cmd/main.go.
        APP_MODE: 'cloud',
        DB_HOST: dbAddress,
        DB_PORT: dbPort,
        // One database per project on the shared RDS instance; keeps the DO name.
        DB_NAME: 'laguna_escondida',
        // RDS Postgres 16 defaults rds.force_ssl=1, so plaintext is refused.
        DB_SSLMODE: 'require',
        // CloudFront key pair ID for signed URL generation (not sensitive).
        CDN_KEY_PAIR_ID: 'K12A0TYQP3OGH7',
        // Observability (Phase 1) — the app exports to the Alloy sidecar over the
        // shared task loopback; Alloy forwards to Grafana Cloud. These are inert
        // until the backend image adds the OTel SDK (implemented separately); the
        // current image simply ignores unknown env. See
        // docs/observability-backend-changes.md.
        OBSERVABILITY_ENABLED: alloyEnabled ? 'true' : 'false',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4317',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
        OTEL_SERVICE_NAME: 'laguna',
        // Ties every span/log/metric to the deployed release (from image-tags.json).
        SERVICE_VERSION: imageTags.laguna,
        ENVIRONMENT: deployEnv,
        // Prometheus /metrics listener the Alloy sidecar scrapes (separate port so
        // it's never exposed via the Cloudflare Tunnel).
        METRICS_PORT: '9090',
        // Edge telemetry relay: the Windows POS boxes POST to the backend's
        // /api/telemetry/v1/* routes, which authenticate the node, stamp tenant
        // identity, and forward the export to Alloy's DEDICATED relay receiver
        // over task loopback (see observability/alloy/ecs-cloud.alloy). Gated on
        // the sidecar: with `-c lagunaAlloy=off` the backend must NOT register
        // the ingest routes, or every edge POST forwards into a void, 502s, and
        // the boxes spin on retry. Unsetting this is also the rollback switch.
        // TELEMETRY_TENANT_ID (the Grafana tenant relayed telemetry lands in) is required
        // with it since the cloud went multi-tenant; it used to default to the org.
        ...(alloyEnabled
          ? {
              TELEMETRY_FORWARD_URL: 'http://127.0.0.1:4319',
              TELEMETRY_TENANT_ID: LAGUNA_ORGANIZATION_ID,
            }
          : {}),
        // Multi-tenant cloud (backend v1.2.0+): no ORGANIZATION_ID (the org comes from
        // each caller; setting it is a boot error), and NODE_ID must be set. It keeps the
        // id Laguna's box derives for the cloud, or the box's sync_state goes stale.
        NODE_ID: LAGUNA_CLOUD_NODE_ID,
        // Required since v1.2.8: the address edge boxes sync against, handed to each box
        // as CLOUD_SYNC_URL at enrollment (POST /api/edge/enroll). Boxes keep it, so it is
        // the tunnel's domain, never an AWS hostname. Host only: clients append /api/sync/...
        PUBLIC_API_URL: LAGUNA_PUBLIC_API_URL,
        // Required since v1.2.11: the laguna-web origin (no path). Invitation links
        // point at it.
        PUBLIC_APP_URL: LAGUNA_PUBLIC_APP_URL,
        // Self-serve signup (POST /api/signup/google). 'false' (or unset) makes it 404,
        // which closes signup without a new image. Signups wait as `pending` until the
        // operator starts the trial (POST /api/platform/organizations/:id/start-trial).
        SIGNUP_ENABLED: 'true',
        // The Google token's audience is checked against this, so it must be the
        // NEXT_PUBLIC_GOOGLE_CLIENT_ID laguna-web was built with. Public, not a secret.
        GOOGLE_CLIENT_ID: LAGUNA_GOOGLE_CLIENT_ID,
        // Where laguna POSTs order/reservation events for marketing-app's agent (it
        // serves /backend/events and /backend/notifications; the backend appends the
        // path). Inside the VPC by Cloud Map name: MarketingStack opens the agent's 8080
        // to laguna. Not a secret. Each organization's signing secret is its
        // marketing_app integration, sealed under INTEGRATION_SECRETS_KEY, so no
        // MARKETING_APP_EVENTS_SECRET_* env. Unset, nothing is recorded or sent.
        ...(marketingEventsEnabled
          ? { MARKETING_APP_EVENTS_URL: `http://whatsapp-agent.${namespace.namespaceName}:8080` }
          : {}),
      },
      secrets: {
        // DB creds are the app-scoped role `laguna_app` (created by
        // scripts/db/create-laguna-role.sql), NOT the shared master `dbadmin`.
        // A leak of these can only touch laguna_escondida — no other database on
        // the shared instance. Values live in the app secret; host/port/name are
        // set above as plain env because CDK knows them, not the secret.
        DB_USER: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'DB_USER'),
        DB_PASSWORD: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'DB_PASSWORD'),
        // Required by config.NewConfig() — any empty value is a fatal boot error.
        JWT_SECRET: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'JWT_SECRET'),
        ADMIN_API_KEY: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'ADMIN_API_KEY'),
        ELECTRONIC_INVOICE_URL: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'ELECTRONIC_INVOICE_URL'),
        ELECTRONIC_INVOICE_USER: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'ELECTRONIC_INVOICE_USER'),
        ELECTRONIC_INVOICE_PASSWORD: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'ELECTRONIC_INVOICE_PASSWORD'),
        STORAGE_BUCKET: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'STORAGE_BUCKET'),
        STORAGE_REGION: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'STORAGE_REGION'),
        CDN_URL: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'CDN_URL'),
        NODE_SYNC_KEY: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'NODE_SYNC_KEY'),
        // AES-256 keys (base64, 32 bytes: `openssl rand -base64 32`) that seal what the
        // backend stores: organizations' provider credentials and notification channel
        // secrets. Unset, those features are off. Losing or rotating one makes the data
        // sealed under it unreadable: back them up. Both MUST exist in the app secret.
        INTEGRATION_SECRETS_KEY: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'INTEGRATION_SECRETS_KEY'),
        NOTIFICATION_SECRETS_KEY: ecs.Secret.fromSecretsManager(lagunaAppSecret, 'NOTIFICATION_SECRETS_KEY'),
        // Raw PEM — entire secret value, no JSON field.
        CDN_PRIVATE_KEY: ecs.Secret.fromSecretsManager(lagunaCfSecret),
      },
    });

    // --- Customer MCP server (sidecar) ---
    // The WhatsApp agent takes takeaway/delivery orders through the backend's MCP
    // server (cmd/mcp-server) with MCP_TOOLSET=customer: only the customer
    // tools. It holds no identity of its own (backend v1.2.1+): each caller sends
    // its organization API key (`Bearer lgk_…`, issued for a user holding ONLY the
    // `agent` role) and every backend call carries that key, so neither the
    // toolset nor a leaked key reaches staff endpoints. The agent's key is the
    // tool-server token set in the marketing console. Same image and release as
    // the app (the binary ships at /app/mcp-server), talking to it over task
    // loopback. Listens on :8090 on the task ENI — the task has a public IP, so
    // the security group is the boundary: MarketingStack opens 8090 to the
    // agent's SG only, and every /mcp call also needs an `lgk_` key.
    // Non-essential: an MCP crash costs the agent its orders tools (it degrades
    // to answering without them), never the POS backend.
    // Needs a laguna image that ships the binary. Skip with -c lagunaMcp=off.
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
        // Alpine runtime: busybox wget, no curl. /health is unauthenticated.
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

    // Grant laguna read/write access to the assets bucket via task role —
    // no explicit AWS credentials needed in the app; the SDK picks up the role.
    assetsBucket.grantReadWrite(laguna.taskDefinition.taskRole);

    // No task-role grant on the CloudFront key: CDN_PRIVATE_KEY is injected at
    // start by the execution role (above) and the backend reads the env var. A
    // task-role grant would let every container in the task, sidecars included,
    // fetch the signing key at any time.

    // Grant laguna DB access — ingress added on imported SG handle
    // so the rule resource lives in this stack.
    dbSgLocal.addIngressRule(
      laguna.securityGroup,
      ec2.Port.tcp(5432),
      // NB: SG rule descriptions reject '>' — keep it to the allowed charset.
      `${laguna.node.id} to postgres`,
    );
  }
}
