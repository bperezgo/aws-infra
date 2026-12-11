import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { EcrStack } from './ecr-stack';
import { MARKETING_DB, MARKETING_OWNER_ROLE } from './marketing-stack';

export interface DbAdminStackProps extends cdk.StackProps {
  projectName: string;
  vpc: ec2.IVpc;
  cluster: ecs.ICluster;
  database: rds.DatabaseInstance;
  dbSecurityGroup: ec2.ISecurityGroup;
  ecr: EcrStack;
  imageTags: { whatsappAgent: string };
}

/**
 * Only DEFINES one-off tasks; nothing runs on deploy, so a stack destroy/replace
 * can never drop a real database. RDS is in isolated subnets, unreachable from a laptop.
 */
export class DbAdminStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: DbAdminStackProps) {
    super(scope, id, props);

    const { projectName, vpc, cluster, database, dbSecurityGroup, ecr, imageTags } = props;

    const adminSg = new ec2.SecurityGroup(this, 'DbAdminSG', {
      vpc,
      description: `${projectName} db-admin one-off task`,
      allowAllOutbound: true,
    });

    // Re-imported so the ingress rule lands in this stack (avoids a cross-stack cycle).
    const dbSgLocal = ec2.SecurityGroup.fromSecurityGroupId(
      this,
      'DbSgImport',
      dbSecurityGroup.securityGroupId,
      { allowAllOutbound: false, mutable: true },
    );
    dbSgLocal.addIngressRule(
      adminSg,
      ec2.Port.tcp(5432),
      'db-admin task to postgres',
    );

    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/ecs/${projectName}-dbadmin`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Own secret so the running whatsapp-agent task can never read the owner password.
    const marketingOwnerSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'MarketingOwnerSecret',
      `${projectName}/marketing/db-owner`,
    );

    const taskDef = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      cpu: 256,
      memoryLimitMiB: 512,
    });

    taskDef.addContainer('dbadmin', {
      // 18, not the RDS server's 16: pg_restore must be >= the pg_dump (18) that wrote
      // the archive. ECR Public mirror avoids Docker Hub rate limits.
      image: ecs.ContainerImage.fromRegistry(
        'public.ecr.aws/docker/library/postgres:18-alpine',
      ),
      // 'postgres' maintenance DB: CREATE DATABASE can't run inside the DB being created.
      environment: {
        PGHOST: database.dbInstanceEndpointAddress,
        PGPORT: database.dbInstanceEndpointPort,
        PGDATABASE: 'postgres',
        PGSSLMODE: 'require',
      },
      secrets: {
        PGUSER: ecs.Secret.fromSecretsManager(database.secret!, 'username'),
        PGPASSWORD: ecs.Secret.fromSecretsManager(database.secret!, 'password'),
        // Role passwords are injected so they never land in a file, the CLI or CloudTrail.
        // Grants read on whole app secrets; acceptable for this already-privileged task.
        LAGUNA_DB_PASSWORD: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'LagunaAppSecret',
            `${projectName}/laguna/app`,
          ),
          'DB_PASSWORD',
        ),
        MARKETING_OWNER_DB_PASSWORD: ecs.Secret.fromSecretsManager(
          marketingOwnerSecret,
          'DB_PASSWORD',
        ),
        MARKETING_SVC_DB_PASSWORD: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'WhatsappAgentAppSecret',
            `${projectName}/whatsapp-agent/app`,
          ),
          'DB_PASSWORD',
        ),
        MARKETING_CONSOLE_DB_PASSWORD: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'ConsoleApiAppSecret',
            `${projectName}/console-api/app`,
          ),
          'DB_PASSWORD',
        ),
        PERSONAL_DB_PASSWORD: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'PersonalDbSecret',
            `${projectName}/db/personal`,
          ),
          'DB_PASSWORD',
        ),
        // Same DSN laguna's Alloy uses, so monitor_ro's password can't drift. The key
        // must exist in laguna/infra or this task fails to start.
        PG_MONITOR_DSN: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'LagunaInfraSecret',
            `${projectName}/laguna/infra`,
          ),
          'PG_MONITOR_DSN',
        ),
      },
      // run-sql.sh overrides this.
      command: ['psql', '-c', 'SELECT 1'],
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'dbadmin' }),
    });

    const migrateTaskDef = new ecs.FargateTaskDefinition(this, 'MarketingMigrateTaskDef', {
      cpu: 256,
      memoryLimitMiB: 512,
    });
    migrateTaskDef.addContainer('migrate', {
      image: ecs.ContainerImage.fromEcrRepository(
        ecr.marketingMigrations,
        imageTags.whatsappAgent,
      ),
      // No password in the URL: lib/pq reads PGPASSWORD.
      command: [
        '-path',
        '/migrations',
        '-database',
        `postgres://${MARKETING_OWNER_ROLE}@${database.dbInstanceEndpointAddress}:` +
          `${database.dbInstanceEndpointPort}/${MARKETING_DB}?sslmode=require`,
        'up',
      ],
      secrets: {
        PGPASSWORD: ecs.Secret.fromSecretsManager(marketingOwnerSecret, 'DB_PASSWORD'),
      },
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'migrate' }),
    });

    // Connects as the owner: catalog tables are read-only to the app and console roles.
    const catalogImportTaskDef = new ecs.FargateTaskDefinition(
      this,
      'MarketingCatalogImportTaskDef',
      { cpu: 256, memoryLimitMiB: 512 },
    );
    catalogImportTaskDef.addContainer('catalog-import', {
      image: ecs.ContainerImage.fromEcrRepository(
        ecr.catalogImport,
        imageTags.whatsappAgent,
      ),
      environment: {
        // No password in the URL: lib/pq/pgx read PGPASSWORD.
        DATABASE_URL:
          `postgres://${MARKETING_OWNER_ROLE}@${database.dbInstanceEndpointAddress}:` +
          `${database.dbInstanceEndpointPort}/${MARKETING_DB}?sslmode=require`,
      },
      secrets: {
        PGPASSWORD: ecs.Secret.fromSecretsManager(marketingOwnerSecret, 'DB_PASSWORD'),
      },
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'catalog-import' }),
    });

    // Consumed by scripts/db/*.sh.
    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'TaskDefArn', { value: taskDef.taskDefinitionArn });
    new cdk.CfnOutput(this, 'AdminSecurityGroupId', {
      value: adminSg.securityGroupId,
    });
    new cdk.CfnOutput(this, 'PublicSubnetIds', {
      value: vpc.publicSubnets.map((s) => s.subnetId).join(','),
    });
    new cdk.CfnOutput(this, 'LogGroupName', { value: logGroup.logGroupName });
    new cdk.CfnOutput(this, 'MarketingMigrateTaskDefArn', {
      value: migrateTaskDef.taskDefinitionArn,
    });
    new cdk.CfnOutput(this, 'MarketingCatalogImportTaskDefArn', {
      value: catalogImportTaskDef.taskDefinitionArn,
    });
  }
}
