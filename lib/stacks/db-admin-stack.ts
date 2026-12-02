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
 * On-demand database admin task — the DELIBERATE, decoupled way to run
 * *data-plane* operations (create databases/roles, import a dump) against the
 * private RDS instance from **inside** the VPC. RDS lives in isolated subnets and
 * is unreachable from a laptop by design, so admin SQL runs from a short-lived
 * Fargate task here.
 *
 * Nothing runs on `cdk deploy` — this stack only DEFINES a runnable task. You
 * trigger it with `scripts/db/run-sql.sh`, which overrides the container command
 * with the SQL to execute. Keeping data-plane work out of the deploy is
 * intentional: a stack destroy/replace must never be able to drop a real
 * database. (See docs/networking-decisions.md sibling note + the runbook.)
 */
export class DbAdminStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: DbAdminStackProps) {
    super(scope, id, props);

    const { projectName, vpc, cluster, database, dbSecurityGroup, ecr, imageTags } = props;

    // SG for the admin task. Needs egress to pull the postgres image and to reach
    // RDS:5432; no inbound. Runs in a public subnet (Mode A) like the app tasks.
    const adminSg = new ec2.SecurityGroup(this, 'DbAdminSG', {
      vpc,
      description: `${projectName} db-admin one-off task`,
      allowAllOutbound: true,
    });

    // Let the admin task reach RDS. Re-import the DB SG by id so this ingress rule
    // resource lives in THIS stack (not the data stack) — avoids a cross-stack
    // cycle, same pattern services-stack uses for the app task.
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

    // Owner of the marketing database; only migrations connect as it. Its own
    // secret so the running whatsapp-agent task can never read it:
    //   aws secretsmanager create-secret --name <projectName>/marketing/db-owner \
    //     --secret-string '{"DB_PASSWORD":"…"}'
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
      // AWS's public mirror of the official postgres image — ships psql/pg_restore,
      // and avoids Docker Hub auth/rate limits. Pinned to 18 (not 16, the RDS server
      // version) because pg_restore must be >= the pg_dump that wrote the archive:
      // our DO dump is made by a local pg_dump 18 (archive format v1.16), which a v16
      // pg_restore refuses ("unsupported version (1.16)"). A newer client doing a
      // DATA-ONLY restore into a PG16 server is fully supported (just COPY/setval),
      // and psql 18 remains fine for all the run-sql.sh scripts against PG16.
      image: ecs.ContainerImage.fromRegistry(
        'public.ecr.aws/docker/library/postgres:18-alpine',
      ),
      // Standard libpq env so `psql` needs no connection flags. Connect to the
      // default 'postgres' maintenance DB — CREATE DATABASE can't run from inside
      // the database being created. Creds come from the RDS master secret (this
      // grants the execution role read on that secret automatically).
      environment: {
        PGHOST: database.dbInstanceEndpointAddress,
        PGPORT: database.dbInstanceEndpointPort,
        PGDATABASE: 'postgres',
        PGSSLMODE: 'require',
      },
      secrets: {
        PGUSER: ecs.Secret.fromSecretsManager(database.secret!, 'username'),
        PGPASSWORD: ecs.Secret.fromSecretsManager(database.secret!, 'password'),
        // Injected so create-laguna-role.sql can set the laguna_app role's password
        // straight from the secret — the value never lands in a file, the CLI, or
        // CloudTrail. NB: this lets the admin task read the app secret (IAM is
        // per-secret); acceptable since the admin task is already privileged.
        LAGUNA_DB_PASSWORD: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'LagunaAppSecret',
            `${projectName}/laguna/app`,
          ),
          'DB_PASSWORD',
        ),
        // For scripts/db/bootstrap-marketing.sql: the owner role runs migrations,
        // the svc role is what whatsapp-agent connects as.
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
        // For scripts/db/bootstrap-marketing.sql: what console-api connects as.
        MARKETING_CONSOLE_DB_PASSWORD: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'ConsoleApiAppSecret',
            `${projectName}/console-api/app`,
          ),
          'DB_PASSWORD',
        ),
        // For scripts/db/create-personal-role.sql: a human login (used over
        // Tailscale) that can SET ROLE into each project's roles on demand.
        //   aws secretsmanager create-secret --name <projectName>/db/personal \
        //     --secret-string '{"DB_PASSWORD":"…"}'
        PERSONAL_DB_PASSWORD: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'PersonalDbSecret',
            `${projectName}/db/personal`,
          ),
          'DB_PASSWORD',
        ),
        // For scripts/db/create-monitor-role.sql: pg_monitor_ro's password is read
        // out of the SAME DSN laguna's Alloy sidecar connects with, so they can't
        // drift. The key must exist in laguna/infra or this task fails to start.
        PG_MONITOR_DSN: ecs.Secret.fromSecretsManager(
          secretsmanager.Secret.fromSecretNameV2(
            this,
            'LagunaInfraSecret',
            `${projectName}/laguna/infra`,
          ),
          'PG_MONITOR_DSN',
        ),
      },
      // Harmless default (a connectivity check); run-sql.sh overrides this.
      command: ['psql', '-c', 'SELECT 1'],
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'dbadmin' }),
    });

    // marketing-app migrations: the release's migrations/ baked onto the migrate
    // CLI (marketing-migrations image, same tag as whatsapp-agent). Run with
    // scripts/db/migrate-marketing.sh BEFORE deploying a new whatsapp-agent image —
    // the service refuses to start below its required schema version.
    const migrateTaskDef = new ecs.FargateTaskDefinition(this, 'MarketingMigrateTaskDef', {
      cpu: 256,
      memoryLimitMiB: 512,
    });
    migrateTaskDef.addContainer('migrate', {
      image: ecs.ContainerImage.fromEcrRepository(
        ecr.marketingMigrations,
        imageTags.whatsappAgent,
      ),
      // lib/pq reads the password from PGPASSWORD, so the URL carries none.
      // migrate-marketing.sh overrides the trailing "up" for down/version/force.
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

    // marketing-app agent catalog import (agent-catalog design D14): the
    // release's catalog/ baked into the catalog-import image, same tag as
    // whatsapp-agent. Idempotent and mandatory: run it with
    // scripts/db/catalog-import.sh AFTER migrate-marketing.sh and BEFORE rolling
    // -marketing/-console (first with -dry-run). Connects as the owner: the
    // catalog tables are read-only to the app and console roles. The image's
    // entrypoint carries -dir/-agents; the script appends flags as the command.
    // Distroless and one-off, so no health check.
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
        // lib/pq/pgx read the password from PGPASSWORD, so the URL carries none.
        DATABASE_URL:
          `postgres://${MARKETING_OWNER_ROLE}@${database.dbInstanceEndpointAddress}:` +
          `${database.dbInstanceEndpointPort}/${MARKETING_DB}?sslmode=require`,
      },
      secrets: {
        PGPASSWORD: ecs.Secret.fromSecretsManager(marketingOwnerSecret, 'DB_PASSWORD'),
      },
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'catalog-import' }),
    });

    // Consumed by scripts/db/run-sql.sh to launch the one-off task.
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
