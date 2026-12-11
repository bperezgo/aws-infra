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
  agentSecurityGroup: ec2.ISecurityGroup;
  ecr: EcrStack;
  imageTags: {
    consoleApi: string;
    cloudflared: string;
    alloy: string;
  };
}

/** Holds marketing_console, the app's grant holder. */
export const MARKETING_CONSOLE_SVC_ROLE = 'marketing_console_svc';
// The console's public origin (its Cloudflare tunnel hostname), no path.
const CONSOLE_PUBLIC_URL = 'https://console.encargadoai.com';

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
        // The OAuth client's redirect URI must be exactly <it>/api/auth/google/callback.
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
        // Only whatsapp-agent holds the private half: the console can't read sealed values back.
        SECRETS_PUBLIC_KEY: ecs.Secret.fromSecretsManager(appSecret, 'SECRETS_PUBLIC_KEY'),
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
        // All four or none (a partial set fails at boot), all prod_ or all test_.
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
