import { Construct } from 'constructs';
import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import { RemovalPolicy } from 'aws-cdk-lib';

export interface EfsVolumeMount {
  fileSystem: efs.IFileSystem;
  accessPoint: efs.IAccessPoint;
  containerPath: string;
  volumeName?: string;
  readOnly?: boolean;
}

export interface EcsServiceProps {
  vpc: ec2.IVpc;
  cluster: ecs.ICluster;
  namespace: servicediscovery.IPrivateDnsNamespace;
  serviceName: string;
  containerImage: ecs.ContainerImage;
  containerPort?: number;
  cpu?: number;
  memory?: number;
  desiredCount?: number;
  useFargateSpot?: boolean;
  environment?: Record<string, string>;
  secrets?: Record<string, ecs.Secret>;
  cloudflareTunnelToken?: string;
  cloudflareTunnelTokenSecret?: ecs.Secret;
  /** Pin a tag from image-tags.json: `latest` re-pulls on every task placement. */
  cloudflaredImage: ecs.ContainerImage;
  /** Both set → a non-essential Alloy sidecar; `alloyConfig` is the HCL content itself. */
  alloyImage?: ecs.ContainerImage;
  alloyConfig?: string;
  alloySecrets?: Record<string, ecs.Secret>;
  /** `false` omits the check: distroless images have no shell or wget to run it. */
  healthCheckPath?: string | false;
  /** Exec form (no shell), e.g. a distroless binary probing itself. Overrides `healthCheckPath`. */
  healthCheckCommand?: string[];
  /**
   * Default true. A Cloud Map instance only turns healthy via a health check and
   * ECS waits on it, so a service without one must set false or the deploy hangs.
   */
  cloudMap?: boolean;
  efsVolumes?: EfsVolumeMount[];
  /** Default true: public subnet + public IP for outbound, since there is no NAT. Inbound stays closed by the SG. */
  publicNetworking?: boolean;
}

export class EcsService extends Construct {
  public readonly service: ecs.FargateService;
  public readonly taskDefinition: ecs.FargateTaskDefinition;
  public readonly securityGroup: ec2.SecurityGroup;
  public readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: EcsServiceProps) {
    super(scope, id);

    const {
      vpc,
      cluster,
      namespace,
      serviceName,
      containerImage,
      containerPort = 8080,
      cpu = 256,
      memory = 512,
      desiredCount = 1,
      useFargateSpot = true,
      environment = {},
      secrets = {},
      cloudflareTunnelToken,
      cloudflareTunnelTokenSecret,
      cloudflaredImage,
      alloyImage,
      alloyConfig,
      alloySecrets = {},
      healthCheckPath = '/health',
      healthCheckCommand,
      cloudMap = true,
      efsVolumes = [],
      publicNetworking = true,
    } = props;

    const hasTunnel = !!(cloudflareTunnelToken || cloudflareTunnelTokenSecret);
    const hasAlloy = !!(alloyImage && alloyConfig);

    // No inbound: the Cloudflare tunnel connects outbound.
    this.securityGroup = new ec2.SecurityGroup(this, 'SG', {
      vpc,
      description: `${serviceName} service`,
      allowAllOutbound: true,
    });

    this.logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/ecs/${serviceName}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const logGroup = this.logGroup;

    // Fargate only accepts fixed CPU/memory pairs, so sidecars double memory
    // (512 -> 1024) rather than adding an arbitrary amount.
    this.taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      cpu,
      memoryLimitMiB: hasTunnel || hasAlloy ? memory * 2 : memory,
    });

    const appMountPoints: ecs.MountPoint[] = efsVolumes.map((v, i) => {
      const volumeName = v.volumeName ?? `efs-${i}`;
      this.taskDefinition.addVolume({
        name: volumeName,
        efsVolumeConfiguration: {
          fileSystemId: v.fileSystem.fileSystemId,
          transitEncryption: 'ENABLED',
          authorizationConfig: {
            accessPointId: v.accessPoint.accessPointId,
            iam: 'ENABLED',
          },
        },
      });
      return {
        sourceVolume: volumeName,
        containerPath: v.containerPath,
        readOnly: v.readOnly ?? false,
      };
    });

    const container = this.taskDefinition.addContainer('app', {
      image: containerImage,
      portMappings: [{ containerPort }],
      environment: {
        SERVICE_NAME: serviceName,
        ...environment,
      },
      secrets,
      logging: ecs.LogDrivers.awsLogs({
        logGroup,
        streamPrefix: 'ecs',
      }),
      healthCheck: !healthCheckCommand && healthCheckPath === false ? undefined : {
        // wget, not curl: the alpine-based images ship busybox wget only.
        command: healthCheckCommand
          ? ['CMD', ...healthCheckCommand]
          : ['CMD-SHELL', `wget --no-verbose --tries=1 --spider http://localhost:${containerPort}${healthCheckPath} || exit 1`],
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        retries: 3,
        startPeriod: cdk.Duration.seconds(60),
      },
    });

    if (appMountPoints.length > 0) {
      container.addMountPoints(...appMountPoints);
    }

    // Re-imported SG so the ingress rule lands in this stack, not the EFS owner's (avoids a cycle).
    efsVolumes.forEach((v, i) => {
      v.fileSystem.grantRootAccess(this.taskDefinition.taskRole);
      v.fileSystem.connections.securityGroups.forEach((sg, j) => {
        const local = ec2.SecurityGroup.fromSecurityGroupId(
          this,
          `EfsSgImport-${i}-${j}`,
          sg.securityGroupId,
          { mutable: true },
        );
        local.addIngressRule(
          this.securityGroup,
          ec2.Port.tcp(2049),
          `${serviceName} NFS`,
        );
      });
    });

    if (hasTunnel) {
      this.taskDefinition.addContainer('cloudflared', {
        image: cloudflaredImage,
        // Without --metrics cloudflared binds a random port; pinned, /ready is probeable
        // from the shared netns (the distroless image can't run its own health check).
        command: ['tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:2000', 'run'],
        environment: cloudflareTunnelTokenSecret
          ? undefined
          : { TUNNEL_TOKEN: cloudflareTunnelToken! },
        secrets: cloudflareTunnelTokenSecret
          ? { TUNNEL_TOKEN: cloudflareTunnelTokenSecret }
          : undefined,
        logging: ecs.LogDrivers.awsLogs({
          logGroup,
          streamPrefix: 'cloudflared',
        }),
        essential: true,
      });
    }

    // Non-essential so a telemetry outage never takes the app down. Fargate has no
    // file mounts, so the config arrives as an env var and is written out at boot.
    if (hasAlloy) {
      this.taskDefinition.addContainer('alloy', {
        image: alloyImage,
        essential: false,
        memoryLimitMiB: 256,
        entryPoint: ['/bin/sh', '-c'],
        command: [
          "printf '%s' \"$ALLOY_CONFIG\" > /tmp/config.alloy && " +
            'exec alloy run /tmp/config.alloy --storage.path=/tmp/alloy-data',
        ],
        environment: { ALLOY_CONFIG: alloyConfig },
        secrets: alloySecrets,
        logging: ecs.LogDrivers.awsLogs({
          logGroup,
          streamPrefix: 'alloy',
        }),
        // The image has bash but no wget/curl, so speak HTTP over /dev/tcp. Being
        // non-essential, UNHEALTHY never replaces the task; it only makes a stall visible.
        healthCheck: {
          command: [
            'CMD',
            '/bin/bash',
            '-c',
            'exec 3<>/dev/tcp/127.0.0.1/12345 && printf "GET /-/ready HTTP/1.0\\r\\n\\r\\n" >&3 && head -1 <&3 | grep -q 200',
          ],
          interval: cdk.Duration.seconds(30),
          timeout: cdk.Duration.seconds(5),
          retries: 3,
          startPeriod: cdk.Duration.seconds(30),
        },
      });
    }

    this.service = new ecs.FargateService(this, 'Service', {
      cluster,
      taskDefinition: this.taskDefinition,
      desiredCount,
      // Otherwise ECS retries a bad boot for ~3h before CloudFormation gives up.
      circuitBreaker: { rollback: true },
      assignPublicIp: publicNetworking,
      securityGroups: [this.securityGroup],
      vpcSubnets: {
        subnetType: publicNetworking
          ? ec2.SubnetType.PUBLIC
          : ec2.SubnetType.PRIVATE_WITH_EGRESS,
      },
      capacityProviderStrategies: [
        {
          capacityProvider: useFargateSpot ? 'FARGATE_SPOT' : 'FARGATE',
          weight: 1,
        },
      ],
      cloudMapOptions: cloudMap
        ? {
            cloudMapNamespace: namespace,
            name: serviceName,
            dnsRecordType: servicediscovery.DnsRecordType.A,
            dnsTtl: cdk.Duration.seconds(10),
          }
        : undefined,
      enableExecuteCommand: true,
    });
  }
}
