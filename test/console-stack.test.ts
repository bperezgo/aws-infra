import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Match } from 'aws-cdk-lib/assertions';
import {
  synthCi,
  synthConsole,
  synthData,
  synthDbAdmin,
  synthEcr,
  synthMarketing,
  TEST_IMAGE_TAGS,
  TEST_PROJECT,
} from './support/harness';

type ContainerDef = {
  Name: string;
  Environment?: Array<{ Name: string; Value: unknown }>;
  Secrets?: Array<{ Name: string; ValueFrom: unknown }>;
  HealthCheck?: { Command: string[] };
  PortMappings?: Array<{ ContainerPort: number }>;
  Image?: unknown;
  Essential?: boolean;
  Memory?: number;
};

const container = (template: ReturnType<typeof synthConsole>['template'], name: string) => {
  const taskDefs = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
  assert.equal(taskDefs.length, 1, 'expected exactly one task definition');
  const c = ((taskDefs[0] as any).Properties.ContainerDefinitions as ContainerDef[]).find(
    (x) => x.Name === name,
  );
  assert.ok(c, `no ${name} container in the task definition`);
  return c;
};

const envOf = (c: ContainerDef): Record<string, unknown> =>
  Object.fromEntries((c.Environment ?? []).map((e) => [e.Name, e.Value]));

const secretNames = (c: ContainerDef): string[] => (c.Secrets ?? []).map((s) => s.Name);

const literal = (v: unknown): string =>
  typeof v === 'string'
    ? v
    : JSON.stringify(v).replace(/\{"Fn::ImportValue":"[^"]*"\}/g, '<token>');

describe('ConsoleStack — console-api service', () => {
  const { template } = synthConsole();

  test('one Fargate Spot service, circuit breaker on, ECS Exec on', () => {
    template.resourceCountIs('AWS::ECS::Service', 1);
    template.hasResourceProperties('AWS::ECS::Service', {
      CapacityProviderStrategy: Match.arrayWith([
        Match.objectLike({ CapacityProvider: 'FARGATE_SPOT', Weight: 1 }),
      ]),
      DeploymentConfiguration: {
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      },
      EnableExecuteCommand: true,
    });
  });

  test('accepts http tool servers, for VPC-internal Cloud Map URLs', () => {
    // laguna's customer MCP is plain http inside the VPC; the console refuses http by default.
    assert.equal(literal(envOf(container(template, 'app')).CONSOLE_ALLOW_HTTP_TOOLS), 'true');
  });

  test('is not registered in Cloud Map (reached only through the tunnel)', () => {
    template.resourceCountIs('AWS::ServiceDiscovery::Service', 0);
    template.hasResourceProperties('AWS::ECS::Service', {
      ServiceRegistries: Match.absent(),
    });
  });

  test('runs the console-api image at its own release tag', () => {
    const image = JSON.stringify(container(template, 'app').Image);
    assert.match(image, /ConsoleApiRepo/);
    assert.match(image, /:v0\.2\.0"/);
  });

  test('app health check runs the binary itself (image is distroless)', () => {
    assert.deepEqual(container(template, 'app').HealthCheck?.Command, [
      'CMD',
      '/app/console-api',
      'healthcheck',
    ]);
  });

  test('listens on 8090 and serves the bundled web app', () => {
    const app = container(template, 'app');
    assert.equal(envOf(app).PORT, '8090');
    assert.ok(app.PortMappings?.some((p) => p.ContainerPort === 8090));
    // The image sets CONSOLE_WEB_DIR; overriding it here would serve the API only.
    assert.ok(!('CONSOLE_WEB_DIR' in envOf(app)));
  });

  test('never runs with the dev-only insecure cookie', () => {
    assert.ok(!('CONSOLE_DEV_INSECURE_COOKIE' in envOf(container(template, 'app'))));
  });

  test('connects as its own login role over SSL, password only via PGPASSWORD', () => {
    // Not marketing_svc: the console holds marketing_console, the agent does not.
    const app = container(template, 'app');
    const url = literal(envOf(app).DATABASE_URL);
    assert.match(url, /postgres:\/\/marketing_console_svc@/);
    assert.match(url, /\/marketing\?sslmode=require/);
    assert.doesNotMatch(url, /marketing_console_svc:/);
    assert.ok(secretNames(app).includes('PGPASSWORD'));
  });

  test('the provisioning token is a secret, never plaintext env', () => {
    const app = container(template, 'app');
    assert.ok(secretNames(app).includes('CONSOLE_PROVISION_TOKEN'));
    assert.ok(!('CONSOLE_PROVISION_TOKEN' in envOf(app)));
  });

  test('seals tool-server and channel secrets with the public half only', () => {
    const app = container(template, 'app');
    assert.ok(secretNames(app).includes('SECRETS_PUBLIC_KEY'));
    // whatsapp-agent alone can open what the console seals.
    assert.ok(!secretNames(app).includes('SECRETS_PRIVATE_KEY'));
  });

  test("shows WhatsApp channels the agent's callback origin, from the app secret", () => {
    const app = container(template, 'app');
    assert.ok(secretNames(app).includes('WHATSAPP_WEBHOOK_BASE_URL'));
    assert.ok(!('WHATSAPP_WEBHOOK_BASE_URL' in envOf(app)));
  });

  test('offers device alerts with the VAPID public key only', () => {
    const app = container(template, 'app');
    assert.ok(secretNames(app).includes('CONSOLE_PUSH_PUBLIC_KEY'));
    // Only whatsapp-agent signs alerts.
    assert.ok(!secretNames(app).includes('WEBPUSH_VAPID_PRIVATE_KEY'));
  });

  test('Google sign-in: client id and secret from the app secret, origin as env', () => {
    const app = container(template, 'app');
    // The three go together (a partial set is a boot error), and the redirect URI
    // registered in Google Cloud is exactly <CONSOLE_PUBLIC_URL>/api/auth/google/callback.
    assert.ok(secretNames(app).includes('CONSOLE_GOOGLE_CLIENT_ID'));
    assert.ok(secretNames(app).includes('CONSOLE_GOOGLE_CLIENT_SECRET'));
    assert.ok(!('CONSOLE_GOOGLE_CLIENT_SECRET' in envOf(app)));
    assert.equal(envOf(app).CONSOLE_PUBLIC_URL, 'https://console.encargadoai.com');
    // Never a fake issuer in a deployment: the default is Google's.
    assert.ok(!('CONSOLE_GOOGLE_ISSUER' in envOf(app)));
  });

  test('consoleGoogle=off drops all three, so the console boots with password sign-in only', () => {
    const { template: off } = synthConsole({ consoleGoogle: 'off' });
    const app = container(off, 'app');
    assert.ok(!secretNames(app).includes('CONSOLE_GOOGLE_CLIENT_ID'));
    assert.ok(!secretNames(app).includes('CONSOLE_GOOGLE_CLIENT_SECRET'));
    assert.ok(!('CONSOLE_PUBLIC_URL' in envOf(app)));
  });

  test("console-api's CONSOLE_PUBLIC_URL is the media bucket's CORS origin", () => {
    // The browser uploads staff media straight to S3 from this origin; if the two
    // drift apart, uploads fail in the browser while the API keeps working.
    const buckets = Object.values(
      synthData().template.findResources('AWS::S3::Bucket', {
        Properties: { BucketName: `${TEST_PROJECT}-media-123456789012` },
      }),
    ) as any[];
    assert.equal(buckets.length, 1);
    const origins = buckets[0].Properties.CorsConfiguration.CorsRules[0].AllowedOrigins;
    assert.deepEqual(origins, [envOf(container(template, 'app')).CONSOLE_PUBLIC_URL]);
  });

  test('TikTok is off until tiktok=on, so the console boots without its keys', () => {
    const app = container(template, 'app');
    const names = [...secretNames(app), ...Object.keys(envOf(app))];
    assert.deepEqual(names.filter((n) => n.startsWith('TIKTOK_')), []);
  });

  test('tiktok=on: key and secret from the app secret, addresses as env, origin kept', () => {
    const { template: on } = synthConsole({ tiktok: 'on', consoleGoogle: 'off' });
    const app = container(on, 'app');
    // All four and CONSOLE_PUBLIC_URL, or console-api fails at boot.
    for (const key of ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET']) {
      assert.ok(secretNames(app).includes(key), key);
      assert.ok(!(key in envOf(app)), key);
    }
    assert.equal(envOf(app).TIKTOK_API_BASE, 'https://business-api.tiktok.com/open_api/v1.3');
    assert.equal(envOf(app).TIKTOK_AUTHORIZE_URL, 'https://www.tiktok.com/v2/auth/authorize');
    assert.equal(envOf(app).CONSOLE_PUBLIC_URL, 'https://console.encargadoai.com');
  });

  const WOMPI_KEYS = [
    'CONSOLE_WOMPI_PUBLIC_KEY',
    'CONSOLE_WOMPI_PRIVATE_KEY',
    'CONSOLE_WOMPI_INTEGRITY_SECRET',
    'CONSOLE_WOMPI_EVENTS_SECRET',
  ];

  test('payments at /checkout: all four Wompi values from the app secret, never env', () => {
    const app = container(template, 'app');
    // All four or none: a partial set fails console-api at boot.
    for (const key of WOMPI_KEYS) {
      assert.ok(secretNames(app).includes(key), key);
      assert.ok(!(key in envOf(app)), key);
    }
    // Production API and Wompi's own widget: the overrides are for a local stack only.
    assert.ok(!('CONSOLE_WOMPI_API_URL' in envOf(app)));
    assert.ok(!('CONSOLE_WOMPI_CHECKOUT_URL' in envOf(app)));
  });

  const VIDEO_R2_KEYS = [
    'VIDEO_R2_ACCOUNT_ID',
    'VIDEO_R2_ACCESS_KEY_ID',
    'VIDEO_R2_SECRET_ACCESS_KEY',
    'VIDEO_R2_BUCKET',
  ];

  test('video media in R2: all four values from the app secret, never env', () => {
    const app = container(template, 'app');
    for (const key of VIDEO_R2_KEYS) {
      assert.ok(secretNames(app).includes(key), key);
      assert.ok(!(key in envOf(app)), key);
    }
    assert.ok(!('VIDEO_R2_ENDPOINT' in envOf(app)));
  });

  test('videoMedia=off drops all four VIDEO_R2_* values', () => {
    const { template: off } = synthConsole({ videoMedia: 'off' });
    const app = container(off, 'app');
    for (const key of VIDEO_R2_KEYS) {
      assert.ok(!secretNames(app).includes(key), key);
      assert.ok(!(key in envOf(app)), key);
    }
  });

  test('throttles sign-in by the client address Cloudflare reports', () => {
    // Every connection arrives from cloudflared on loopback.
    assert.equal(
      envOf(container(template, 'app')).CONSOLE_CLIENT_IP_HEADER,
      'CF-Connecting-IP',
    );
  });

  test('ships a cloudflared sidecar reading its token from the infra secret', () => {
    assert.ok(secretNames(container(template, 'cloudflared')).includes('TUNNEL_TOKEN'));
  });

  test('opens Postgres (5432) from the service to the DB security group', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 5432,
      ToPort: 5432,
    });
  });

  test('accepts no inbound traffic of its own', () => {
    // Public subnet + public IP: any ingress rule would expose /internal/provision.
    // The rules this stack adds land on imported SGs (Postgres, the agent).
    const sgs = Object.values(template.findResources('AWS::EC2::SecurityGroup'));
    for (const sg of sgs) {
      assert.equal((sg as any).Properties.SecurityGroupIngress, undefined);
    }
    const rules = Object.values(template.findResources('AWS::EC2::SecurityGroupIngress'));
    assert.ok(rules.every((r: any) => [5432, 8080].includes(r.Properties.FromPort)));
    assert.ok(rules.every((r: any) => 'Fn::ImportValue' in r.Properties.GroupId));
  });

  test('calls the agent inside the VPC, by its Cloud Map name', () => {
    const url = JSON.stringify(envOf(container(template, 'app')).AGENT_INTERNAL_URL);
    assert.match(url, /http:\/\/whatsapp-agent\./);
    assert.match(url, /:8080/);
  });

  test('authenticates to the agent with the user session, no shared secret', () => {
    const app = container(template, 'app');
    assert.ok(!secretNames(app).includes('AGENT_INTERNAL_SECRET'));
    assert.ok(!('AGENT_INTERNAL_SECRET' in envOf(app)));
  });

  test('opens the agent (8080) to console-api only', () => {
    // The agent runs in a public subnet with a public IP: the SG keeps 8080 off
    // the internet, so the source must be console-api's SG.
    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 8080,
      ToPort: 8080,
      SourceSecurityGroupId: { 'Fn::GetAtt': [Match.stringLikeRegexp('^ConsoleApiSG'), 'GroupId'] },
      CidrIp: Match.absent(),
    });
  });

  test('log group is /ecs/console-api', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/ecs/console-api' });
  });
});

// The browser's presigned POST to uploads/ is checked against console-api's own
// s3:PutObject. ListBucket makes a missing key a 404, not a 403.
const s3Statements = (template: ReturnType<typeof synthConsole>['template']) =>
  Object.values(template.findResources('AWS::IAM::Policy'))
    .flatMap((p: any) => p.Properties.PolicyDocument.Statement as any[])
    .filter((st) => ([] as string[]).concat(st.Action).some((a) => a.startsWith('s3:')));
const onMedia = (st: any, suffix: string) =>
  ([] as unknown[]).concat(st.Resource).some((r) => {
    const j = JSON.stringify(r);
    return /MediaBucket/.test(j) && j.endsWith(`${suffix}"]]}`);
  });
const allows = (sts: any[], action: string, suffix: string) =>
  sts.some(
    (st) => st.Effect === 'Allow' && [].concat(st.Action).includes(action as never) && onMedia(st, suffix),
  );

describe('ConsoleStack — staff media', () => {
  const { template } = synthConsole();
  const sts = s3Statements(template);

  test('puts uploads/* (what the presigned POST is checked against), gets outbound/*', () => {
    assert.ok(allows(sts, 's3:PutObject', '/uploads/*'));
    assert.ok(allows(sts, 's3:GetObject', '/outbound/*'));
  });

  test('gets and deletes library/* (the media library it serves and removes)', () => {
    assert.ok(allows(sts, 's3:GetObject', '/library/*'));
    assert.ok(allows(sts, 's3:DeleteObject', '/library/*'));
    assert.ok(!allows(sts, 's3:PutObject', '/library/*'), 'only the agent writes library/');
  });

  test('only gets received/* (serves customer files)', () => {
    assert.ok(allows(sts, 's3:GetObject', '/received/*'));
    assert.ok(!allows(sts, 's3:PutObject', '/received/*'));
    assert.ok(!allows(sts, 's3:DeleteObject', '/received/*'));
  });

  test('lists the bucket only for outbound/*, library/* and received/*', () => {
    const list = sts.filter((st) => [].concat(st.Action).includes('s3:ListBucket' as never));
    assert.equal(list.length, 1);
    assert.ok(/MediaBucket/.test(JSON.stringify(list[0].Resource)));
    assert.ok(!JSON.stringify(list[0].Resource).includes('/'), 'ListBucket is on the bucket ARN');
    assert.deepEqual(list[0].Condition, {
      StringLike: { 's3:prefix': ['outbound/*', 'library/*', 'received/*'] },
    });
  });

  test('cannot read or delete uploads/*', () => {
    assert.ok(!allows(sts, 's3:GetObject', '/uploads/*'));
    assert.ok(!allows(sts, 's3:DeleteObject', '/uploads/*'));
  });

  test('is told the bucket and region, never an endpoint', () => {
    const env = envOf(container(template, 'app'));
    assert.match(literal(env.MEDIA_S3_BUCKET), /MediaBucket|<token>/);
    assert.equal(env.MEDIA_S3_REGION, 'us-east-1');
    assert.ok(!('MEDIA_S3_ENDPOINT' in env));
  });

  test('videos are on: no MEDIA_VIDEO', () => {
    assert.ok(!('MEDIA_VIDEO' in envOf(container(template, 'app'))));
  });

  test('staffVideo=off sets MEDIA_VIDEO=off', () => {
    const { template: off } = synthConsole({ staffVideo: 'off' });
    assert.equal(envOf(container(off, 'app')).MEDIA_VIDEO, 'off');
  });

  test('staffMedia=off drops the env and every S3 grant', () => {
    const { template: off } = synthConsole({ staffMedia: 'off' });
    const env = envOf(container(off, 'app'));
    assert.ok(!('MEDIA_S3_BUCKET' in env));
    assert.ok(!('MEDIA_S3_REGION' in env));
    assert.ok(!('MEDIA_VIDEO' in env));
    assert.equal(s3Statements(off).length, 0);
  });
});

describe('ConsoleStack — escape hatches', () => {
  test('consoleDesiredCount=0 parks the service', () => {
    const { template } = synthConsole({ consoleDesiredCount: 0 });
    template.hasResourceProperties('AWS::ECS::Service', { DesiredCount: 0 });
  });

  test('consoleAgentApi=off drops the agent URL and its ingress', () => {
    const { template } = synthConsole({ consoleAgentApi: 'off' });
    assert.ok(!('AGENT_INTERNAL_URL' in envOf(container(template, 'app'))));
    const rules = Object.values(template.findResources('AWS::EC2::SecurityGroupIngress'));
    assert.ok(!rules.some((r: any) => r.Properties.FromPort === 8080));
  });

  test('consoleTunnel=off drops cloudflared and stops trusting its header', () => {
    const { template } = synthConsole({ consoleTunnel: 'off' });
    assert.ok(!('CONSOLE_CLIENT_IP_HEADER' in envOf(container(template, 'app'))));
    const taskDef = Object.values(template.findResources('AWS::ECS::TaskDefinition'))[0] as any;
    assert.ok(
      !taskDef.Properties.ContainerDefinitions.some((c: ContainerDef) => c.Name === 'cloudflared'),
    );
  });
});

describe('ConsoleStack — telemetry (Alloy sidecar)', () => {
  const { template } = synthConsole();
  const allContainers = (t: typeof template): ContainerDef[] =>
    (Object.values(t.findResources('AWS::ECS::TaskDefinition'))[0] as any).Properties
      .ContainerDefinitions;
  const grafanaKeys = ['GRAFANA_CLOUD_OTLP_ENDPOINT', 'GRAFANA_CLOUD_OTLP_USER', 'GRAFANA_CLOUD_OTLP_TOKEN'];

  test('runs an alloy collector next to the app and cloudflared', () => {
    const names = allContainers(template).map((c) => c.Name);
    for (const n of ['app', 'cloudflared', 'alloy']) assert.ok(names.includes(n), `missing ${n}`);
  });

  test('alloy is non-essential and hard-capped at 256 MiB', () => {
    const alloy = container(template, 'alloy');
    assert.equal(alloy.Essential, false);
    assert.equal(alloy.Memory, 256);
  });

  test('alloy runs the shared OTLP forwarder, without Langfuse', () => {
    const cfg = envOf(container(template, 'alloy')).ALLOY_CONFIG as string;
    assert.match(cfg, /endpoint\s*=\s*"127\.0\.0\.1:4318"/);
    assert.ok(!cfg.includes('0.0.0.0'));
    assert.doesNotMatch(cfg, /langfuse/i);
  });

  test('app exports OTLP/HTTP to the loopback collector', () => {
    assert.equal(
      envOf(container(template, 'app')).OTEL_EXPORTER_OTLP_ENDPOINT,
      'http://127.0.0.1:4318',
    );
  });

  test('identifies as console-api, in whatsapp-agent\'s environment, at its image tag', () => {
    const env = envOf(container(template, 'app'));
    assert.equal(env.OTEL_SERVICE_NAME, 'console-api');
    const agentAttrs = String(
      envOf(
        (Object.values(synthMarketing().template.findResources('AWS::ECS::TaskDefinition'))[0] as any)
          .Properties.ContainerDefinitions.find((c: ContainerDef) => c.Name === 'app'),
      ).OTEL_RESOURCE_ATTRIBUTES,
    );
    const agentEnv = /deployment\.environment\.name=([^,]+)/.exec(agentAttrs)?.[1];
    assert.ok(agentEnv, 'whatsapp-agent reports a deployment environment');
    assert.equal(env.ENVIRONMENT, agentEnv);
    assert.equal(env.SERVICE_VERSION, TEST_IMAGE_TAGS.consoleApi);
  });

  test('alloy reads the Grafana Cloud credentials from <proj>/console-api/infra', () => {
    const alloy = container(template, 'alloy');
    for (const key of grafanaKeys) {
      const s = (alloy.Secrets ?? []).find((x) => x.Name === key);
      assert.ok(s, `alloy needs ${key}`);
      const from = JSON.stringify(s.ValueFrom);
      assert.ok(from.includes(`${TEST_PROJECT}/console-api/infra`), `${key} from the infra secret`);
      assert.ok(from.includes(`:${key}::`), `${key} reads its own key`);
    }
  });

  test('the app holds no Grafana Cloud credentials', () => {
    const app = container(template, 'app');
    const names = [...Object.keys(envOf(app)), ...secretNames(app)];
    assert.ok(!names.some((n) => n.startsWith('GRAFANA_CLOUD_')), names.join(','));
  });

  test('task size stays 256 CPU / 1024 MiB with the collector', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', { Cpu: '256', Memory: '1024' });
  });

  test('consoleAlloy=off drops the collector, its secrets and the OTLP endpoint', () => {
    const { template: off } = synthConsole({ consoleAlloy: 'off' });
    const cs = allContainers(off);
    assert.ok(!cs.some((c) => c.Name === 'alloy'));
    const secrets = cs.flatMap(secretNames);
    assert.ok(!secrets.some((n) => n.startsWith('GRAFANA_CLOUD_')), secrets.join(','));
    assert.ok(!('OTEL_EXPORTER_OTLP_ENDPOINT' in envOf(container(off, 'app'))));
  });
});

describe('EcrStack — console repo', () => {
  test('console-api repo is retained', () => {
    synthEcr().template.hasResource('AWS::ECR::Repository', {
      Properties: Match.objectLike({ RepositoryName: 'console-api' }),
      DeletionPolicy: 'Retain',
    });
  });
});

describe('CiStack — marketing-app release role pushes the console image', () => {
  test('the marketing push role can push to console-api', () => {
    const { template } = synthCi();
    const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
    assert.match(policies, /ConsoleApiRepo/);
  });
});

describe('DbAdminStack — console login role', () => {
  test('admin task can set the console role password from its secret', () => {
    const { template } = synthDbAdmin();
    const admin = Object.values(template.findResources('AWS::ECS::TaskDefinition'))
      .flatMap((td) => (td as any).Properties.ContainerDefinitions as ContainerDef[])
      .find((c) => c.Name === 'dbadmin');
    assert.ok(admin);
    assert.ok(secretNames(admin).includes('MARKETING_CONSOLE_DB_PASSWORD'));
  });
});
