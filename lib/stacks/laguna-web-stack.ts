import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { Construct } from 'constructs';
import { otlpForwardAlloyConfig, TELEMETRY_ENV } from '../alloy-config';
import { EcsService } from '../constructs/ecs-service';
import { EcrStack } from './ecr-stack';

export interface LagunaWebStackProps extends cdk.StackProps {
  projectName: string;
  vpc: ec2.IVpc;
  cluster: ecs.ICluster;
  namespace: servicediscovery.IPrivateDnsNamespace;
  /** laguna's task SG: the UI calls its API on 8080. */
  lagunaSecurityGroup: ec2.ISecurityGroup;
  ecr: EcrStack;
  imageTags: {
    lagunaWeb: string;
    cloudflared: string;
    alloy: string;
  };
}

/**
 * Separate from ServicesStack so a UI deploy never rolls the backend. The Next
 * server makes every backend call, over Cloud Map, so laguna needs no public hostname.
 */
export class LagunaWebStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: LagunaWebStackProps) {
    super(scope, id, props);

    const { projectName, vpc, cluster, namespace, lagunaSecurityGroup, ecr, imageTags } = props;

    const ctx = (key: string): string | undefined => {
      const v = this.node.tryGetContext(key);
      return v === undefined ? undefined : String(v);
    };
    const desiredCount = Number(ctx('webDesiredCount') ?? 1);
    const tunnelEnabled = ctx('webTunnel') !== 'off';
    // Off drops the sidecar, its Grafana secrets and the OTLP env together.
    const alloyEnabled = ctx('webAlloy') !== 'off';
    const port = 3000;
    const lagunaPort = 8080;

    // ECS injects every key at task start, so each must exist unless its sidecar is off.
    const infraSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'LagunaWebInfraSecret',
      `${projectName}/laguna-web/infra`,
    );

    const web = new EcsService(this, 'LagunaWeb', {
      vpc,
      cluster,
      namespace,
      serviceName: 'laguna-web',
      containerImage: ecs.ContainerImage.fromEcrRepository(ecr.lagunaWeb, imageTags.lagunaWeb),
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
      // A static file, so the check passes while laguna is down. 127.0.0.1, not
      // localhost: busybox wget may try ::1 first, and Next listens on IPv4 only.
      healthCheckCommand: ['wget', '--no-verbose', '--tries=1', '--spider', `http://127.0.0.1:${port}/favicon.svg`],
      cloudMap: false,
      environment: {
        NODE_ENV: 'production',
        PORT: String(port),
        // Unset, Next standalone listens only on the container hostname's interface.
        HOSTNAME: '0.0.0.0',
        // Runtime, server-side only: never inlined for the browser.
        NEXT_PUBLIC_API_URL: `http://laguna.${namespace.namespaceName}:${lagunaPort}/api`,
        ...(alloyEnabled
          ? {
              OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
              OTEL_SERVICE_NAME: 'laguna-web',
              OTEL_RESOURCE_ATTRIBUTES:
                `deployment.environment.name=${TELEMETRY_ENV},` +
                `service.version=${imageTags.lagunaWeb}`,
            }
          : {}),
      },
    });

    // Re-imported so the rule lands in this stack; on laguna's own SG it makes a cycle.
    const lagunaSgLocal = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'LagunaSgImport',
      lagunaSecurityGroup.securityGroupId,
      { allowAllOutbound: false, mutable: true },
    );
    lagunaSgLocal.addIngressRule(
      web.securityGroup,
      ec2.Port.tcp(lagunaPort),
      'laguna-web to laguna API',
    );
  }
}
