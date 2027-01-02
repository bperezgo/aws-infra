import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import { Match, Template } from 'aws-cdk-lib/assertions';
import {
  synthCi,
  synthDbAdmin,
  synthEcr,
  synthMarketing,
  TEST_PROJECT,
} from './support/harness';

type ContainerDef = {
  Name: string;
  Environment?: Array<{ Name: string; Value: unknown }>;
  Secrets?: Array<{ Name: string; ValueFrom: unknown }>;
  HealthCheck?: unknown;
  Essential?: boolean;
  Memory?: number;
  Command?: unknown[];
  Image?: unknown;
};

const containers = (template: Template): ContainerDef[] => {
  const taskDefs = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
  assert.equal(taskDefs.length, 1, 'expected exactly one task definition');
  return (taskDefs[0] as any).Properties.ContainerDefinitions;
};

const container = (template: Template, name: string): ContainerDef => {
  const c = containers(template).find((x) => x.Name === name);
  assert.ok(c, `no ${name} container in the task definition`);
  return c;
};

const envOf = (c: ContainerDef): Record<string, unknown> =>
  Object.fromEntries((c.Environment ?? []).map((e) => [e.Name, e.Value]));

const secretNames = (c: ContainerDef): string[] => (c.Secrets ?? []).map((s) => s.Name);

// Flatten a CFN value (string or Fn::Join) to its literal parts so a DATABASE_URL
// built from a token-valued RDS endpoint can still be pattern-matched.
const literal = (v: unknown): string =>
  typeof v === 'string'
    ? v
    : JSON.stringify(v).replace(/\{"Fn::ImportValue":"[^"]*"\}/g, '<token>');

const alloyDirectives = (template: Template): string => {
  const cfg = envOf(container(template, 'alloy')).ALLOY_CONFIG;
  assert.equal(typeof cfg, 'string', 'ALLOY_CONFIG must be a plain string');
  return (cfg as string)
    .split('\n')
    .map((line) => line.replace(/(^|\s)\/\/.*$/, ''))
    .join('\n');
};

describe('MarketingStack — whatsapp-agent service', () => {
  const { template } = synthMarketing();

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

  test('TikTok is off until tiktok=on, so the agent starts without its keys', () => {
    const app = container(template, 'app');
    const names = [...secretNames(app), ...Object.keys(envOf(app))];
    assert.deepEqual(names.filter((n) => n.startsWith('TIKTOK_')), []);
  });

  test('tiktok=on: key and secret from the app secret, and no API override', () => {
    const app = container(synthMarketing({ tiktok: 'on' }).template, 'app');
    assert.ok(secretNames(app).includes('TIKTOK_CLIENT_KEY'));
    assert.ok(secretNames(app).includes('TIKTOK_CLIENT_SECRET'));
    // The override is for the local fake; the agent warns at startup when it is set.
    assert.deepEqual(Object.keys(envOf(app)).filter((n) => n.startsWith('TIKTOK_')), []);
  });

  test('is registered in Cloud Map as whatsapp-agent, for console-api', () => {
    // The Cloud Map registration only turns healthy via the container health check;
    // without one every deploy hangs (CLAUDE.md).
    template.resourceCountIs('AWS::ServiceDiscovery::Service', 1);
    template.hasResourceProperties('AWS::ServiceDiscovery::Service', { Name: 'whatsapp-agent' });
    template.hasResourceProperties('AWS::ECS::Service', {
      ServiceRegistries: Match.arrayWith([Match.objectLike({ RegistryArn: Match.anyValue() })]),
    });
  });

  test('task def is 256 CPU / 1024 MB with sidecars', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Cpu: '256',
      Memory: '1024',
    });
  });

  test('app health check runs the binary itself (image is distroless)', () => {
    // gcr.io/distroless/static has no /bin/sh and no wget: a CMD-SHELL check can
    // never pass, so the check is exec-form and probes liveness, not readiness.
    const hc = container(template, 'app').HealthCheck as { Command: string[] };
    assert.deepEqual(hc.Command, ['CMD', '/app/whatsapp-agent', 'healthcheck']);
  });

  test('connects as marketing_svc over SSL, password only via PGPASSWORD secret', () => {
    const app = container(template, 'app');
    const url = literal(envOf(app).DATABASE_URL);
    assert.match(url, /postgres:\/\/marketing_svc@/);
    assert.match(url, /\/marketing\?sslmode=require/);
    assert.doesNotMatch(url, /marketing_svc:/);
    assert.ok(secretNames(app).includes('PGPASSWORD'));
  });

  test('model key and contact id key are secrets, never plaintext env', () => {
    const app = container(template, 'app');
    const env = envOf(app);
    for (const name of ['ANTHROPIC_API_KEY', 'CONTACT_ID_KEY']) {
      assert.ok(secretNames(app).includes(name), `${name} must be a secret`);
      assert.ok(!(name in env), `${name} must not be plaintext env`);
    }
  });

  test('WhatsApp credentials are per channel in the console, not task env', () => {
    const app = container(template, 'app');
    for (const name of ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET']) {
      assert.ok(!secretNames(app).includes(name), `${name} must not be injected`);
      assert.ok(!(name in envOf(app)), `${name} must not be env`);
    }
  });

  test('model tuning and staff escalation number come from the app secret', () => {
    // A secret key the task def doesn't name never reaches the container
    // (escalations once silently fell back to the public contact).
    const app = container(template, 'app');
    const env = envOf(app);
    for (const name of ['CLAUDE_MODEL', 'CLAUDE_EFFORT', 'STAFF_WHATSAPP_LAGUNA_ESCONDIDA']) {
      assert.ok(secretNames(app).includes(name), `${name} must be injected from the secret`);
      assert.ok(!(name in env), `${name} must not be plaintext env`);
    }
  });

  test('transcribes voice notes with the TRANSCRIBE_* settings from the app secret', () => {
    const app = container(template, 'app');
    const env = envOf(app);
    for (const name of ['TRANSCRIBE_API_KEY', 'TRANSCRIBE_API_BASE', 'TRANSCRIBE_MODEL']) {
      assert.ok(secretNames(app).includes(name), `${name} must be injected from the secret`);
      assert.ok(!(name in env), `${name} must not be plaintext env`);
    }
  });

  test('opens sealed tool-server and channel secrets with the private key, a secret', () => {
    const app = container(template, 'app');
    assert.ok(secretNames(app).includes('SECRETS_PRIVATE_KEY'));
    assert.ok(!('SECRETS_PRIVATE_KEY' in envOf(app)));
  });

  test('signs staff device alerts with the VAPID keys, from the secret', () => {
    // Unset, no device is alerted.
    const app = container(template, 'app');
    const env = envOf(app);
    for (const name of ['WEBPUSH_VAPID_PRIVATE_KEY', 'WEBPUSH_VAPID_PUBLIC_KEY', 'WEBPUSH_SUBJECT']) {
      assert.ok(secretNames(app).includes(name), `${name} must be injected from the secret`);
      assert.ok(!(name in env), `${name} must not be plaintext env`);
    }
  });

  test('links handoff notifications and device alerts to the console', () => {
    // Unset, the agent warns and notifications carry no link.
    const app = container(template, 'app');
    assert.ok(secretNames(app).includes('CONSOLE_BASE_URL'));
    assert.ok(!('CONSOLE_BASE_URL' in envOf(app)));
  });

  test('app holds no telemetry-backend credentials (Alloy does)', () => {
    const names = secretNames(container(template, 'app')).join(',');
    assert.doesNotMatch(names, /GRAFANA|LANGFUSE/);
  });

  test('fails safe on customer data: serve readiness, no content in telemetry', () => {
    const env = envOf(container(template, 'app'));
    assert.equal(env.ASSISTANT_READINESS, 'serve');
    // Renamed in marketing-app v0.0.6; the old name would be silently ignored.
    assert.ok(!('PRODUCT_READINESS' in env));
    assert.equal(env.TELEMETRY_CONTENT, 'none');
    assert.equal(env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT, 'false');
  });

  test('exports OTLP/HTTP to the alloy sidecar over loopback', () => {
    const env = envOf(container(template, 'app'));
    assert.equal(env.OTEL_EXPORTER_OTLP_ENDPOINT, 'http://127.0.0.1:4318');
    assert.equal(env.OTEL_SERVICE_NAME, 'whatsapp-agent');
    assert.match(String(env.OTEL_RESOURCE_ATTRIBUTES), /service\.version=v0\.1\.0/);
  });

  test('labels telemetry as the production marketing service, apart from laguna', () => {
    const attrs = String(envOf(container(template, 'app')).OTEL_RESOURCE_ATTRIBUTES);
    assert.match(attrs, /(^|,)service\.namespace=marketing(,|$)/);
    // The cdk.json `env` ("dev") names the stacks; this deployment serves real
    // customers, so its telemetry says production regardless.
    assert.match(attrs, /(^|,)deployment\.environment\.name=production(,|$)/);
  });

  test('ships a cloudflared sidecar reading its token from the infra secret', () => {
    assert.ok(secretNames(container(template, 'cloudflared')).includes('TUNNEL_TOKEN'));
  });

  test('alloy is non-essential, capped at 256 MiB, and holds the Grafana Cloud creds', () => {
    const alloy = container(template, 'alloy');
    assert.equal(alloy.Essential, false);
    assert.equal(alloy.Memory, 256);
    assert.ok(secretNames(alloy).includes('GRAFANA_CLOUD_OTLP_TOKEN'));
  });

  test('alloy receiver binds loopback only, never the public task ENI', () => {
    const cfg = alloyDirectives(template);
    assert.match(cfg, /127\.0\.0\.1:4318/);
    assert.doesNotMatch(cfg, /0\.0\.0\.0/);
  });

  test('alloy queues are bounded and protected by a memory limiter', () => {
    const cfg = alloyDirectives(template);
    assert.match(cfg, /otelcol\.processor\.memory_limiter/);
    assert.match(cfg, /queue_size\s*=/);
  });

  test('alloy keeps idle OTLP connections open longer than the 60s metric interval', () => {
    // Alloy's default idle_timeout is 1m, exactly the Go SDK's export interval:
    // the app reuses a keep-alive connection just as Alloy closes it, and that
    // minute of metrics is lost ("connection reset by peer").
    const m = alloyDirectives(template).match(/idle_timeout\s*=\s*"(\d+)m"/);
    assert.ok(m, 'otlp receiver must set idle_timeout');
    assert.ok(Number(m[1]) > 1, `idle_timeout ${m[1]}m must exceed the 1m export interval`);
  });

  test('Langfuse is on by default: traces fan out to it, keys on Alloy only', () => {
    // On in code, not a deploy flag: a flag left off one `cdk deploy` silently
    // dropped the branch from production.
    const cfg = alloyDirectives(template);
    assert.match(cfg, /otelcol\.exporter\.otlphttp "langfuse"/);
    // Traces fan out to both destinations; Langfuse's renames stay on its branch.
    assert.match(cfg, /otelcol\.processor\.transform\.langfuse\.input/);
    assert.match(cfg, /otelcol\.exporter\.otlphttp\.grafana_cloud\.input/);
    const alloySecrets = secretNames(container(template, 'alloy'));
    for (const k of ['LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'LANGFUSE_OTLP_ENDPOINT']) {
      assert.ok(alloySecrets.includes(k), `alloy needs ${k}`);
    }
  });

  test('opens Postgres (5432) from the service to the DB security group', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 5432,
      ToPort: 5432,
    });
  });

  test('no static orders env: tool servers live in the console DB', () => {
    const app = container(template, 'app');
    assert.ok(!Object.keys(envOf(app)).some((k) => k.startsWith('ORDERS_MCP')));
    assert.ok(!secretNames(app).some((k) => k.startsWith('ORDERS_MCP')));
  });

  test('opens the MCP port (8090) on laguna to this service only', () => {
    // laguna runs in a public subnet with a public IP: the SG is what keeps the
    // MCP listener off the internet, so the source must be the agent's SG.
    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 8090,
      ToPort: 8090,
      SourceSecurityGroupId: Match.anyValue(),
      CidrIp: Match.absent(),
    });
  });

  test('log group is /ecs/whatsapp-agent', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/ecs/whatsapp-agent',
    });
  });
});

describe('MarketingStack — escape hatches', () => {
  test('whatsappAgentLangfuse=off drops the Langfuse exporter and its keys', () => {
    const { template } = synthMarketing({ whatsappAgentLangfuse: 'off' });
    assert.doesNotMatch(alloyDirectives(template), /langfuse/i);
    assert.doesNotMatch(secretNames(container(template, 'alloy')).join(','), /LANGFUSE/);
  });

  test('whatsappAgentAlloy=off drops the sidecar AND the OTLP endpoint', () => {
    // Unset OTLP endpoint is the app's "no telemetry" switch; leaving it set with
    // no collector would just log export failures forever.
    const { template } = synthMarketing({ whatsappAgentAlloy: 'off' });
    assert.ok(!containers(template).some((c) => c.Name === 'alloy'));
    assert.ok(!('OTEL_EXPORTER_OTLP_ENDPOINT' in envOf(container(template, 'app'))));
  });

  test('whatsappAgentTunnel=off drops cloudflared', () => {
    const { template } = synthMarketing({ whatsappAgentTunnel: 'off' });
    assert.ok(!containers(template).some((c) => c.Name === 'cloudflared'));
  });

  test('whatsappAgentOrders=off drops the ingress to laguna customer MCP', () => {
    const { template } = synthMarketing({ whatsappAgentOrders: 'off' });
    const rules = Object.values(template.findResources('AWS::EC2::SecurityGroupIngress'));
    assert.ok(!rules.some((r: any) => r.Properties.FromPort === 8090));
  });

  test('whatsappAgentDesiredCount=0 parks the service', () => {
    const { template } = synthMarketing({ whatsappAgentDesiredCount: 0 });
    template.hasResourceProperties('AWS::ECS::Service', { DesiredCount: 0 });
  });

  test('whatsappAgentReadiness only accepts serve|develop', () => {
    const { template } = synthMarketing({ whatsappAgentReadiness: 'develop' });
    assert.equal(envOf(container(template, 'app')).ASSISTANT_READINESS, 'develop');
    assert.throws(() => synthMarketing({ whatsappAgentReadiness: 'yolo' }), /serve|develop/);
  });
});

describe('MarketingStack — rendered Alloy config is pinned', () => {
  // The fixtures predate the shared otlp-forward.alloy: directive lines must still match
  // them in order. Regenerate only for an intended pipeline change.
  const directives = (cfg: string) =>
    cfg.split('\n').filter((l) => l.trim() !== '' && !/^\s*\/\//.test(l));
  const fixture = (name: string) =>
    fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
  const rendered = (template: ReturnType<typeof synthMarketing>['template']) =>
    envOf(container(template, 'alloy')).ALLOY_CONFIG as string;

  for (const [label, context, name] of [
    ['with Langfuse on', {}, 'whatsapp-agent-alloy.langfuse-on.alloy'],
    ['with whatsappAgentLangfuse=off', { whatsappAgentLangfuse: 'off' }, 'whatsapp-agent-alloy.langfuse-off.alloy'],
  ] as const) {
    test(`${label}, ALLOY_CONFIG has the fixture's directives, unchanged`, () => {
      const cfg = rendered(synthMarketing(context).template);
      assert.deepEqual(directives(cfg), directives(fixture(name)));
    });

    test(`${label}, ALLOY_CONFIG carries no comments`, () => {
      const cfg = rendered(synthMarketing(context).template);
      assert.doesNotMatch(cfg, /^\s*\/\//m);
    });
  }
});

describe('EcrStack — marketing repos', () => {
  const { template } = synthEcr();

  test('marketing-app release repos are retained', () => {
    for (const name of ['whatsapp-agent', 'marketing-migrations', 'console-api', 'catalog-import']) {
      template.hasResource('AWS::ECR::Repository', {
        Properties: Match.objectLike({ RepositoryName: name }),
        DeletionPolicy: 'Retain',
      });
    }
  });
});

describe('CiStack — marketing-app release role', () => {
  const { template } = synthCi();

  // marketing-app's OIDC tokens use GitHub's immutable subject format
  // (owner@ownerId/repo@repoId), not the legacy owner/repo form laguna uses.
  test('only v* tags of the marketing-app repo can assume the push role', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'gha-marketing-ecr-push',
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Condition: Match.objectLike({
              StringLike: {
                'token.actions.githubusercontent.com:sub':
                  'repo:test-owner@42921391/marketing-app@1377597523:ref:refs/tags/v*',
              },
            }),
          }),
        ]),
      },
    });
  });
});

describe('CiStack — marketing push role pushes the video converter', () => {
  test('the ECR push statement includes the video-converter repo', () => {
    const { template } = synthCi();
    const roleName = 'gha-marketing-ecr-push';
    const role = Object.entries(template.findResources('AWS::IAM::Role')).find(
      ([, r]: [string, any]) => r.Properties.RoleName === roleName,
    );
    assert.ok(role);
    const policy = Object.values(template.findResources('AWS::IAM::Policy')).find((p: any) =>
      JSON.stringify(p.Properties.Roles).includes(role[0]),
    ) as any;
    const push = (policy.Properties.PolicyDocument.Statement as any[]).find((st) =>
      ([] as string[]).concat(st.Action).includes('ecr:PutImage'),
    );
    assert.match(JSON.stringify(push.Resource), /VideoConverterRepo/);
  });
});

describe('DbAdminStack — marketing migrations task', () => {
  const { template } = synthDbAdmin();

  const migrate = (): ContainerDef => {
    for (const td of Object.values(template.findResources('AWS::ECS::TaskDefinition'))) {
      const c = (td as any).Properties.ContainerDefinitions.find(
        (x: ContainerDef) => x.Name === 'migrate',
      );
      if (c) return c;
    }
    assert.fail('no migrate container in the dbadmin stack');
  };

  test('runs migrate up as the database owner, password via PGPASSWORD secret', () => {
    const c = migrate();
    const cmd = literal(c.Command);
    assert.match(cmd, /postgres:\/\/marketing_owner@/);
    assert.match(cmd, /sslmode=require/);
    assert.match(cmd, /"up"/);
    assert.doesNotMatch(cmd, /marketing_owner:/);
    assert.ok(secretNames(c).includes('PGPASSWORD'));
  });

  test('uses the marketing-migrations image at the whatsapp-agent release tag', () => {
    const image = JSON.stringify(migrate().Image);
    assert.match(image, /MarketingMigrationsRepo/);
    assert.match(image, /:v0\.1\.0"/);
  });

  test('admin task can set both marketing role passwords from secrets', () => {
    const admin = Object.values(template.findResources('AWS::ECS::TaskDefinition'))
      .flatMap((td) => (td as any).Properties.ContainerDefinitions as ContainerDef[])
      .find((c) => c.Name === 'dbadmin');
    assert.ok(admin);
    const names = secretNames(admin);
    assert.ok(names.includes('MARKETING_OWNER_DB_PASSWORD'));
    assert.ok(names.includes('MARKETING_SVC_DB_PASSWORD'));
  });

  test('exports the migrate task def for scripts/db/migrate-marketing.sh', () => {
    template.hasOutput('MarketingMigrateTaskDefArn', {});
  });
});

// The agent's task SG takes no other inbound traffic: without this rule laguna's
// /backend/* events time out and expire after 72 hours.
describe('MarketingStack — laguna events into the agent', () => {
  test('opens the agent (8080) to laguna only', () => {
    const { template } = synthMarketing();
    const rules = Object.values(
      template.findResources('AWS::EC2::SecurityGroupIngress'),
    ) as any[];
    const toAgent = rules.filter((r) => r.Properties.FromPort === 8080);
    assert.equal(toAgent.length, 1, 'exactly one 8080 ingress rule');
    assert.equal(toAgent[0].Properties.IpProtocol, 'tcp');
    assert.ok(toAgent[0].Properties.SourceSecurityGroupId, 'source must be laguna\'s SG');
    assert.equal(toAgent[0].Properties.CidrIp, undefined);
    // Standalone, not inline on the SG: console's own 8080 rule is a standalone resource
    // and an inline set on the same SG would strip it on the next update.
    const sgs = Object.values(template.findResources('AWS::EC2::SecurityGroup')) as any[];
    for (const sg of sgs) assert.equal(sg.Properties.SecurityGroupIngress, undefined);
  });

  test('lagunaMarketingEvents=off drops the rule', () => {
    const { template } = synthMarketing({ lagunaMarketingEvents: 'off' });
    const rules = Object.values(
      template.findResources('AWS::EC2::SecurityGroupIngress'),
    ) as any[];
    assert.ok(!rules.some((r) => r.Properties.FromPort === 8080));
  });
});

// ListBucket makes a missing key a 404 (upload_not_found), not a 403.
describe('MarketingStack — staff media', () => {
  const { template } = synthMarketing();

  const s3Statements = (t: Template) =>
    Object.values(t.findResources('AWS::IAM::Policy'))
      .filter((p: any) => /TaskRole/.test(JSON.stringify(p.Properties.Roles)))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement as any[])
      .filter((st) => ([] as string[]).concat(st.Action).some((a) => a.startsWith('s3:')));
  const onMedia = (st: any, suffix: string) =>
    ([] as unknown[]).concat(st.Resource).some((r) => {
      const j = JSON.stringify(r);
      return /MediaBucket/.test(j) && j.endsWith(`${suffix}"]]}`);
    });
  const allows = (sts: any[], action: string, suffix: string) =>
    sts.some(
      (st) =>
        st.Effect === 'Allow' &&
        ([] as string[]).concat(st.Action).includes(action) &&
        onMedia(st, suffix),
    );
  const sts = s3Statements(template);

  test('gets and deletes uploads/*', () => {
    assert.ok(allows(sts, 's3:GetObject', '/uploads/*'));
    assert.ok(allows(sts, 's3:DeleteObject', '/uploads/*'));
    assert.ok(!allows(sts, 's3:PutObject', '/uploads/*'), 'only the browser writes uploads/');
  });

  test('puts, gets and deletes outbound/*', () => {
    for (const a of ['s3:PutObject', 's3:GetObject', 's3:DeleteObject']) {
      assert.ok(allows(sts, a, '/outbound/*'), `${a} on outbound/*`);
    }
  });

  test('puts and gets library/* (prepares and sends library files)', () => {
    assert.ok(allows(sts, 's3:PutObject', '/library/*'));
    assert.ok(allows(sts, 's3:GetObject', '/library/*'));
    assert.ok(!allows(sts, 's3:DeleteObject', '/library/*'), 'only the console deletes library/');
  });

  test('puts and deletes received/* (keeps customer files, retention removes them)', () => {
    assert.ok(allows(sts, 's3:PutObject', '/received/*'));
    assert.ok(allows(sts, 's3:DeleteObject', '/received/*'));
    assert.ok(!allows(sts, 's3:GetObject', '/received/*'), 'only the console reads received/');
  });

  test('lists the bucket only for uploads/*, outbound/* and library/*', () => {
    const list = sts.filter((st) => ([] as string[]).concat(st.Action).includes('s3:ListBucket'));
    assert.equal(list.length, 1);
    assert.ok(/MediaBucket/.test(JSON.stringify(list[0].Resource)));
    assert.ok(!JSON.stringify(list[0].Resource).includes('/'), 'ListBucket is on the bucket ARN');
    assert.deepEqual(list[0].Condition, {
      StringLike: { 's3:prefix': ['uploads/*', 'outbound/*', 'library/*'] },
    });
  });

  test('is told the bucket and region, never an endpoint', () => {
    const env = envOf(container(template, 'app'));
    assert.match(literal(env.MEDIA_S3_BUCKET), /MediaBucket|<token>/);
    assert.equal(env.MEDIA_S3_REGION, 'us-east-1');
    assert.ok(!('MEDIA_S3_ENDPOINT' in env));
  });

  test('turning media on does not resize the task (256 CPU / 1024 MiB with sidecars)', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', { Cpu: '256', Memory: '1024' });
  });

  test('staffMedia=off drops the env and every S3 grant', () => {
    const { template: off } = synthMarketing({ staffMedia: 'off' });
    const env = envOf(container(off, 'app'));
    for (const k of ['MEDIA_S3_BUCKET', 'MEDIA_S3_REGION', 'MEDIA_VIDEO', 'MEDIA_CONVERTER']) {
      assert.ok(!(k in env), `${k} still set`);
    }
    assert.equal(s3Statements(off).length, 0);
    off.hasResourceProperties('AWS::ECS::TaskDefinition', { Cpu: '256', Memory: '1024' });
  });
});

describe('MarketingStack — video converter function', () => {
  const { template } = synthMarketing();
  const functions = (t: Template) =>
    Object.entries(t.findResources('AWS::Lambda::Function')) as [string, any][];
  const [fnId, fn] = functions(template)[0];
  const functionRole = () =>
    Object.values(template.findResources('AWS::IAM::Policy')).filter((p: any) =>
      JSON.stringify(p.Properties.Roles).includes(fn.Properties.Role['Fn::GetAtt'][0]),
    ) as any[];
  const functionStatements = () =>
    functionRole().flatMap((p) => p.Properties.PolicyDocument.Statement as any[]);
  const actionsOf = (st: any) => ([] as string[]).concat(st.Action);

  test('is one image function on x86_64 outside the VPC', () => {
    assert.equal(functions(template).length, 1);
    assert.equal(fn.Properties.PackageType, 'Image');
    assert.deepEqual(fn.Properties.Architectures, ['x86_64']);
    assert.ok(!('VpcConfig' in fn.Properties));
  });

  test('runs the video-converter image at the whatsappAgent tag', () => {
    const uri = JSON.stringify(fn.Properties.Code.ImageUri);
    assert.match(uri, /\/video-converter:v0\.1\.0/);
  });

  test('is sized for one 200 MB, 3-minute video', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      MemorySize: 3008,
      EphemeralStorage: { Size: 1024 },
      Timeout: 360,
      ReservedConcurrentExecutions: Match.absent(),
    });
  });

  test('keeps logs for one week', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      RetentionInDays: 7,
    });
    assert.ok(fn.Properties.LoggingConfig.LogGroup);
  });

  test('has a stable name and logs to its default /aws/lambda group', () => {
    const name = `${TEST_PROJECT}-video-converter`;
    assert.equal(fn.Properties.FunctionName, name);
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: `/aws/lambda/${name}`,
      RetentionInDays: 7,
    });
  });

  test('is told the bucket and region', () => {
    const env = fn.Properties.Environment.Variables;
    assert.match(literal(env.MEDIA_S3_BUCKET), /MediaBucket|<token>/);
    assert.equal(env.MEDIA_S3_REGION, 'us-east-1');
  });

  test('gets uploads/*, puts outbound/* and library/*, lists only uploads/*', () => {
    const sts = functionStatements();
    const on = (action: string, suffix: string) =>
      sts.some(
        (st) =>
          actionsOf(st).includes(action) &&
          ([] as unknown[]).concat(st.Resource).some((r) => {
            const j = JSON.stringify(r);
            return /MediaBucket/.test(j) && j.endsWith(`${suffix}"]]}`);
          }),
      );
    assert.ok(on('s3:GetObject', '/uploads/*'));
    assert.ok(on('s3:PutObject', '/outbound/*'));
    assert.ok(on('s3:PutObject', '/library/*'));
    assert.ok(!on('s3:GetObject', '/outbound/*'));
    assert.ok(!on('s3:GetObject', '/library/*'));
    const list = sts.filter((st) => actionsOf(st).includes('s3:ListBucket'));
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].Condition, { StringLike: { 's3:prefix': ['uploads/*'] } });
  });

  test('cannot delete and has no s3 grant on "*" or a whole bucket', () => {
    for (const st of functionStatements().filter((s) => actionsOf(s).some((a) => a.startsWith('s3:')))) {
      assert.ok(!actionsOf(st).includes('s3:DeleteObject'));
      for (const r of ([] as unknown[]).concat(st.Resource)) {
        assert.notEqual(r, '*');
        assert.ok(!JSON.stringify(r).endsWith('"/*"]]}'));
      }
    }
  });

  test('only the agent task role may invoke it, with no resource policy or URL', () => {
    const invokes = Object.values(template.findResources('AWS::IAM::Policy')).flatMap((p: any) =>
      (p.Properties.PolicyDocument.Statement as any[])
        .filter((st) => actionsOf(st).includes('lambda:InvokeFunction'))
        .map((st) => ({ policy: p, st })),
    );
    assert.equal(invokes.length, 1);
    const { policy, st } = invokes[0];
    assert.match(JSON.stringify(policy.Properties.Roles), /WhatsappAgent.*TaskRole/);
    assert.ok(JSON.stringify(st.Resource).includes(fnId));
    template.resourceCountIs('AWS::Lambda::Permission', 0);
    template.resourceCountIs('AWS::Lambda::Url', 0);
  });

  test('tells the agent to convert through it and not to turn videos off', () => {
    const env = envOf(container(template, 'app'));
    assert.equal(env.MEDIA_CONVERTER, 'lambda');
    assert.deepEqual(env.MEDIA_CONVERTER_FUNCTION, { Ref: fnId });
    for (const k of ['MEDIA_VIDEO', 'MEDIA_FFMPEG', 'MEDIA_FFPROBE', 'MEDIA_CONVERT_CONCURRENCY']) {
      assert.ok(!(k in env), `${k} still set`);
    }
  });

  test('keeps the agent task at 256 CPU / 1024 MiB', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', { Cpu: '256', Memory: '1024' });
  });

  test('staffVideo=off removes the function and its grants and turns videos off', () => {
    const { template: off } = synthMarketing({ staffVideo: 'off' });
    off.resourceCountIs('AWS::Lambda::Function', 0);
    const lambdaActions = Object.values(off.findResources('AWS::IAM::Policy'))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement as any[])
      .flatMap(actionsOf)
      .filter((a) => a.startsWith('lambda:'));
    assert.deepEqual(lambdaActions, []);
    const env = envOf(container(off, 'app'));
    assert.equal(env.MEDIA_VIDEO, 'off');
    assert.ok(!Object.keys(env).some((k) => k.startsWith('MEDIA_CONVERTER')));
    assert.ok('MEDIA_S3_BUCKET' in env);
    off.hasResourceProperties('AWS::ECS::TaskDefinition', { Cpu: '256', Memory: '1024' });
  });

  test('staffMedia=off removes the function too', () => {
    const { template: off } = synthMarketing({ staffMedia: 'off' });
    off.resourceCountIs('AWS::Lambda::Function', 0);
    assert.ok(!Object.keys(envOf(container(off, 'app'))).some((k) => k.startsWith('MEDIA_')));
  });
});
