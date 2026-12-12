#!/usr/bin/env node
import 'source-map-support/register';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { loadAppConfig, loadImageTags, loadOpsConfig } from '../lib/config';
import { NetworkStack } from '../lib/stacks/network-stack';
import { DataStack } from '../lib/stacks/data-stack';
import { EcrStack } from '../lib/stacks/ecr-stack';
import { CiStack } from '../lib/stacks/ci-stack';
import { ServicesStack } from '../lib/stacks/services-stack';
import { DbAdminStack } from '../lib/stacks/db-admin-stack';
import { MarketingStack } from '../lib/stacks/marketing-stack';
import { LagunaWebStack } from '../lib/stacks/laguna-web-stack';
import { ConsoleStack } from '../lib/stacks/console-stack';
import { TailscaleStack } from '../lib/stacks/tailscale-stack';
import { addCostStack } from '../lib/stacks/cost-stack';
import { MonitoringStack } from '../lib/stacks/monitoring-stack';
import { Guardrails } from '../lib/aspects/guardrails';

const app = new cdk.App();

cdk.Aspects.of(app).add(new Guardrails());

const cfg = loadAppConfig(app);
const ops = loadOpsConfig(app);
const imageTags = loadImageTags(path.join(__dirname, '..'));

const env: cdk.Environment = { account: cfg.account, region: cfg.region };

cdk.Tags.of(app).add('Project', cfg.projectName);
cdk.Tags.of(app).add('Environment', cfg.environment);
cdk.Tags.of(app).add('ManagedBy', 'cdk');

const network = new NetworkStack(app, `${cfg.projectName}-network`, {
  env,
  projectName: cfg.projectName,
});
cdk.Tags.of(network).add('Service', 'network');

const data = new DataStack(app, `${cfg.projectName}-data`, {
  env,
  projectName: cfg.projectName,
  vpc: network.vpc,
});
cdk.Tags.of(data).add('Service', 'data');

const ecr = new EcrStack(app, `${cfg.projectName}-ecr`, {
  env,
  projectName: cfg.projectName,
});
cdk.Tags.of(ecr).add('Service', 'ecr');

const ci = new CiStack(app, `${cfg.projectName}-ci`, {
  env,
  projectName: cfg.projectName,
  ecr,
  githubOwner: cfg.githubOwner,
});
cdk.Tags.of(ci).add('Service', 'ci');

const services = new ServicesStack(app, `${cfg.projectName}-services`, {
  env,
  projectName: cfg.projectName,
  vpc: network.vpc,
  cluster: network.cluster,
  namespace: network.namespace,
  database: data.database,
  dbSecurityGroup: data.dbSecurityGroup,
  ecr,
  assetsBucket: data.assetsBucket,
  imageTags,
});
cdk.Tags.of(services).add('Service', 'services');

const marketing = new MarketingStack(app, `${cfg.projectName}-marketing`, {
  env,
  projectName: cfg.projectName,
  vpc: network.vpc,
  cluster: network.cluster,
  namespace: network.namespace,
  database: data.database,
  dbSecurityGroup: data.dbSecurityGroup,
  lagunaSecurityGroup: services.lagunaSecurityGroup,
  mediaBucket: data.mediaBucket,
  ecr,
  imageTags,
});
cdk.Tags.of(marketing).add('Service', 'marketing');

const consoleStack = new ConsoleStack(app, `${cfg.projectName}-console`, {
  env,
  projectName: cfg.projectName,
  vpc: network.vpc,
  cluster: network.cluster,
  namespace: network.namespace,
  database: data.database,
  dbSecurityGroup: data.dbSecurityGroup,
  agentSecurityGroup: marketing.agentSecurityGroup,
  mediaBucket: data.mediaBucket,
  ecr,
  imageTags,
});
cdk.Tags.of(consoleStack).add('Service', 'console');

const web = new LagunaWebStack(app, `${cfg.projectName}-web`, {
  env,
  projectName: cfg.projectName,
  vpc: network.vpc,
  cluster: network.cluster,
  namespace: network.namespace,
  lagunaSecurityGroup: services.lagunaSecurityGroup,
  ecr,
  imageTags,
});
cdk.Tags.of(web).add('Service', 'web');

const dbAdmin = new DbAdminStack(app, `${cfg.projectName}-dbadmin`, {
  env,
  projectName: cfg.projectName,
  vpc: network.vpc,
  cluster: network.cluster,
  database: data.database,
  dbSecurityGroup: data.dbSecurityGroup,
  ecr,
  imageTags,
});
cdk.Tags.of(dbAdmin).add('Service', 'dbadmin');

const monitoring = new MonitoringStack(app, `${cfg.projectName}-monitoring`, {
  env,
  projectName: cfg.projectName,
  grafana: ops.grafana,
});
cdk.Tags.of(monitoring).add('Service', 'monitoring');

// Opt-in: needs a live SSM AMI lookup, so offline synth leaves it out.
const tailscaleAuthKeyArn = app.node.tryGetContext('tailscaleAuthKeyArn') as string | undefined;
if (tailscaleAuthKeyArn) {
  new TailscaleStack(app, `${cfg.projectName}-tailscale`, {
    env,
    projectName: cfg.projectName,
    vpc: network.vpc,
    dbSecurityGroup: data.dbSecurityGroup,
    tailscaleAuthKeySecretArn: tailscaleAuthKeyArn,
  });
}

addCostStack(app, {
  projectName: cfg.projectName,
  account: cfg.account,
  alertEmail: ops.alertEmail,
  monthlyBudgetUsd: 50,
});
