import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { Construct } from 'constructs';
import { otlpForwardAlloyConfig, TELEMETRY_ENV } from '../alloy-config';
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
  /** whatsapp-agent's task SG: console-api calls its internal API on 8080. */
  agentSecurityGroup: ec2.ISecurityGroup;
  ecr: EcrStack;
  imageTags: {
    consoleApi: string;
    cloudflared: string;
    alloy: string;
  };
}

/** console-api's login role; holds marketing_console, the app's grant holder. */
export const MARKETING_CONSOLE_SVC_ROLE = 'marketing_console_svc';
// The console's public origin (its Cloudflare tunnel hostname), no path.
const CONSOLE_PUBLIC_URL = 'https://console.encargadoai.com';

/**
 * marketing-app's operations console: console-api, a Go service that serves the
 * built console-web from the same origin (its session cookie is SameSite=Strict),
 * reached through its own Cloudflare Tunnel.
 *
 * A stack of its own, apart from MarketingStack, so a console deploy never rolls
 * the WhatsApp agent. It reads the agent's database through the
 * marketing_console role; schema changes still go through the migrate task in
 * DbAdminStack first — the service refuses to boot on an older schema.
 *
 * `/internal/provision` must not be reachable from the internet: block it at the
 * Cloudflare edge (a WAF rule on the hostname) and provision over an SSM
 * port-forward instead. The task SG takes no inbound traffic.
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
      ecr,
      imageTags,
    } = props;

    const ctx = (key: string): string | undefined => {
      const v = this.node.tryGetContext(key);
      return v === undefined ? undefined : String(v);
    };
    const desiredCount = Number(ctx('consoleDesiredCount') ?? 1);
    const tunnelEnabled = ctx('consoleTunnel') !== 'off';
    // Staff replies and handbacks go to the agent's internal API, inside the VPC
    // by its Cloud Map name. Each call carries the editor's own session, which
    // the agent resolves: no shared secret. Off: no URL, and replying answers 503.
    const agentApiEnabled = ctx('consoleAgentApi') !== 'off';
    // Google sign-in, sign-up and invitation acceptance (marketing-app >= v0.0.21).
    // Off: none of the three is set and only password sign-in shows. The client id
    // and secret must be in the app secret before deploying with it on.
    const googleEnabled = ctx('consoleGoogle') !== 'off';
    // Traces, metrics and logs through a loopback Alloy sidecar to Grafana Cloud
    // (the shared otlp-forward.alloy, no Langfuse). Off: no sidecar, no Grafana
    // secrets, and no OTLP endpoint, which is the app's "no telemetry" switch.
    const alloyEnabled = ctx('consoleAlloy') !== 'off';
    const agentPort = 8080;
    const port = 8090;

    // What the running app reads. Create once (all keys must exist or the task
    // fails to start):
    //   aws secretsmanager create-secret --name <projectName>/console-api/app \
    //     --secret-string '{"DB_PASSWORD":"…","CONSOLE_PROVISION_TOKEN":"…",
    //       "SECRETS_PUBLIC_KEY":"…","CONSOLE_PUSH_PUBLIC_KEY":"…",
    //       "CONSOLE_GOOGLE_CLIENT_ID":"…","CONSOLE_GOOGLE_CLIENT_SECRET":"…",
    //       "CONSOLE_WOMPI_PUBLIC_KEY":"…","CONSOLE_WOMPI_PRIVATE_KEY":"…",
    //       "CONSOLE_WOMPI_INTEGRITY_SECRET":"…","CONSOLE_WOMPI_EVENTS_SECRET":"…"}'
    // DB_PASSWORD is marketing_console_svc's — the db-admin task sets the role from it.
    const appSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'ConsoleApiAppSecret',
      `${projectName}/console-api/app`,
    );
    // What the sidecars read: CF_TUNNEL_TOKEN (cloudflared) and
    // GRAFANA_CLOUD_OTLP_{ENDPOINT,USER,TOKEN} (alloy). Its own tunnel and secret,
    // so neither the agent's nor laguna's task can read it. Every key must exist
    // before deploying (ECS injects them all at task start), unless the sidecar
    // that reads it is off.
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
      // CONSOLE_WEB_DIR comes from the image.
      environment: {
        PORT: String(port),
        DATABASE_URL: databaseUrl,
        LOG_LEVEL: 'info',
        // Tool servers inside the VPC are plain http by Cloud Map name (laguna's
        // customer MCP: http://laguna.<namespace>:8090/mcp); their tokens never
        // leave the VPC, and the SG on the far end admits only the agent.
        CONSOLE_ALLOW_HTTP_TOOLS: 'true',
        // Behind the tunnel every connection comes from cloudflared on loopback,
        // so the per-source sign-in throttle would lump all clients together.
        // Safe to trust: the SG takes no inbound, so only cloudflared reaches it.
        ...(tunnelEnabled ? { CONSOLE_CLIENT_IP_HEADER: 'CF-Connecting-IP' } : {}),
        ...(agentApiEnabled
          ? { AGENT_INTERNAL_URL: `http://whatsapp-agent.${namespace.namespaceName}:${agentPort}` }
          : {}),
        // The origin staff use. Google returns to <it>/api/auth/google/callback (the
        // OAuth client's redirect URI must match exactly) and invitation links point
        // at it. Goes together with the Google client id and secret below.
        ...(googleEnabled ? { CONSOLE_PUBLIC_URL: CONSOLE_PUBLIC_URL } : {}),
        // Unset means no telemetry at all in this app, so it follows the sidecar.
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
        // Seals tool-server tokens and channel secrets; only whatsapp-agent holds
        // the private half, so the console can never read one back.
        SECRETS_PUBLIC_KEY: ecs.Secret.fromSecretsManager(appSecret, 'SECRETS_PUBLIC_KEY'),
        // The VAPID public key browsers subscribe to device alerts with: the
        // agent's WEBPUSH_VAPID_PUBLIC_KEY (marketing-app >= v0.0.10).
        CONSOLE_PUSH_PUBLIC_KEY: ecs.Secret.fromSecretsManager(
          appSecret,
          'CONSOLE_PUSH_PUBLIC_KEY',
        ),
        // A Web application OAuth client; the secret also signs the flow's cookies.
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
        // Paying at /checkout through Wompi (POST /webhooks/wompi, receipts, reminders).
        // The merchant's events URL is <CONSOLE_PUBLIC_URL>/webhooks/wompi; API and
        // widget default to Wompi production. All four together (a partial set fails
        // at boot), all of one environment (prod_/test_).
        ...Object.fromEntries(
          [
            'CONSOLE_WOMPI_PUBLIC_KEY',
            'CONSOLE_WOMPI_PRIVATE_KEY',
            'CONSOLE_WOMPI_INTEGRITY_SECRET',
            'CONSOLE_WOMPI_EVENTS_SECRET',
          ].map((key) => [key, ecs.Secret.fromSecretsManager(appSecret, key)]),
        ),
      },
    });

    const dbSgLocal = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'DbSgImport',
      dbSecurityGroup.securityGroupId,
      { allowAllOutbound: false, mutable: true },
    );
    dbSgLocal.addIngressRule(console.securityGroup, ec2.Port.tcp(5432), 'console-api to postgres');

    if (agentApiEnabled) {
      // Re-imported so the rule lands in this (consuming) stack, like the DB rule.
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
