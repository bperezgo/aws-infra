import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Match } from 'aws-cdk-lib/assertions';
import {
  synthCi,
  synthEcr,
  synthLagunaWeb,
  synthMarketing,
  TEST_IMAGE_TAGS,
  TEST_PROJECT,
} from './support/harness';

// laguna's operations UI (Next.js), formerly on Netlify. It runs as its own
// Fargate service behind its own Cloudflare Tunnel and reaches the backend
// server-side, over the VPC. Its own stack so a UI deploy never rolls laguna.

type ContainerDef = {
  Name: string;
  Environment?: Array<{ Name: string; Value: unknown }>;
  Secrets?: Array<{ Name: string; ValueFrom: unknown }>;
  HealthCheck?: { Command: string[] };
  PortMappings?: Array<{ ContainerPort: number }>;
  Essential?: boolean;
  Memory?: number;
};

const containers = (template: ReturnType<typeof synthLagunaWeb>['template']) => {
  const taskDefs = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
  assert.equal(taskDefs.length, 1, 'expected exactly one task definition');
  return (taskDefs[0] as any).Properties.ContainerDefinitions as ContainerDef[];
};
const container = (template: ReturnType<typeof synthLagunaWeb>['template'], name: string) => {
  const c = containers(template).find((x) => x.Name === name);
  assert.ok(c, `no ${name} container in the task definition`);
  return c;
};
const envOf = (c: ContainerDef): Record<string, unknown> =>
  Object.fromEntries((c.Environment ?? []).map((e) => [e.Name, e.Value]));
const literal = (v: unknown): string =>
  typeof v === 'string'
    ? v
    : JSON.stringify(v).replace(/\{"Fn::ImportValue":"[^"]*"\}/g, '<token>');

describe('LagunaWebStack — laguna-web service', () => {
  const { template } = synthLagunaWeb();

  test('one Fargate Spot service, circuit breaker on', () => {
    template.resourceCountIs('AWS::ECS::Service', 1);
    template.hasResourceProperties('AWS::ECS::Service', {
      CapacityProviderStrategy: Match.arrayWith([
        Match.objectLike({ CapacityProvider: 'FARGATE_SPOT', Weight: 1 }),
      ]),
      DeploymentConfiguration: {
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      },
    });
  });

  test('serves Next on 3000, bound to all interfaces', () => {
    const app = container(template, 'app');
    assert.deepEqual(app.PortMappings, [{ ContainerPort: 3000, Protocol: 'tcp' }]);
    const env = envOf(app);
    assert.equal(literal(env.PORT), '3000');
    // Next standalone binds HOSTNAME; the container hostname would make it
    // listen on the task's own name only and fail the health check.
    assert.equal(literal(env.HOSTNAME), '0.0.0.0');
    assert.equal(literal(env.NODE_ENV), 'production');
  });

  test('reaches the backend over its Cloud Map name, not the internet', () => {
    const url = literal(envOf(container(template, 'app')).NEXT_PUBLIC_API_URL);
    assert.match(url, /^http:\/\/laguna\..+:8080\/api$/);
  });

  test('carries no secret values: the app has no secrets, only the tunnel token', () => {
    assert.deepEqual(container(template, 'app').Secrets ?? [], []);
    assert.deepEqual(
      (container(template, 'cloudflared').Secrets ?? []).map((s) => s.Name),
      ['TUNNEL_TOKEN'],
    );
  });

  test('health check does not depend on the backend being up', () => {
    // /favicon.svg is a static file, so a laguna outage or deploy never fails
    // (and so never rolls back) the UI.
    const cmd = (container(template, 'app').HealthCheck?.Command ?? []).join(' ');
    assert.match(cmd, /127\.0\.0\.1:3000\/favicon\.svg/);
    assert.doesNotMatch(cmd, /\/api\//);
  });

  test('is not registered in Cloud Map: nothing calls it inside the VPC', () => {
    const svc = Object.values(template.findResources('AWS::ECS::Service'))[0] as any;
    assert.equal(svc.Properties.ServiceRegistries, undefined);
  });

  test('laguna admits the web task on 8080, from this stack', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 8080,
      ToPort: 8080,
      SourceSecurityGroupId: Match.anyValue(),
      Description: Match.stringLikeRegexp('laguna-web'),
    });
  });

  test('the task SG takes no inbound traffic', () => {
    const sgs = Object.values(template.findResources('AWS::EC2::SecurityGroup')) as any[];
    for (const sg of sgs) assert.equal(sg.Properties.SecurityGroupIngress, undefined);
  });

  test('webTunnel=off drops cloudflared', () => {
    const { template: t } = synthLagunaWeb({ webTunnel: 'off' });
    assert.ok(!containers(t).some((c) => c.Name === 'cloudflared'));
  });

  test('webDesiredCount=0 parks the service', () => {
    const { template: t } = synthLagunaWeb({ webDesiredCount: 0 });
    t.hasResourceProperties('AWS::ECS::Service', { DesiredCount: 0 });
  });
});

describe('LagunaWebStack — telemetry (Alloy sidecar)', () => {
  const { template } = synthLagunaWeb();
  const secretNames = (c: ContainerDef) => (c.Secrets ?? []).map((x) => x.Name);
  const grafanaKeys = ['GRAFANA_CLOUD_OTLP_ENDPOINT', 'GRAFANA_CLOUD_OTLP_USER', 'GRAFANA_CLOUD_OTLP_TOKEN'];
  // Server-side traces only for now: @vercel/otel in the frontend's
  // instrumentation.ts reads the standard OTel env below.
  const attrs = () =>
    Object.fromEntries(
      String(envOf(container(template, 'app')).OTEL_RESOURCE_ATTRIBUTES ?? '')
        .split(',')
        .filter(Boolean)
        .map((kv) => kv.split('=') as [string, string]),
    );

  test('runs an alloy collector next to the app and cloudflared', () => {
    const names = containers(template).map((c) => c.Name);
    for (const n of ['app', 'cloudflared', 'alloy']) assert.ok(names.includes(n), `missing ${n}`);
  });

  test('alloy is non-essential and hard-capped at 256 MiB', () => {
    const alloy = container(template, 'alloy');
    assert.equal(alloy.Essential, false);
    assert.equal(alloy.Memory, 256);
  });

  test('alloy runs the shared OTLP forwarder on loopback, without Langfuse', () => {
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

  test('identifies as laguna-web, in whatsapp-agent\'s environment, at its image tag', () => {
    assert.equal(envOf(container(template, 'app')).OTEL_SERVICE_NAME, 'laguna-web');
    const agentAttrs = String(
      envOf(
        (Object.values(synthMarketing().template.findResources('AWS::ECS::TaskDefinition'))[0] as any)
          .Properties.ContainerDefinitions.find((c: ContainerDef) => c.Name === 'app'),
      ).OTEL_RESOURCE_ATTRIBUTES,
    );
    const agentEnv = /deployment\.environment\.name=([^,]+)/.exec(agentAttrs)?.[1];
    assert.ok(agentEnv);
    assert.equal(attrs()['deployment.environment.name'], agentEnv);
    assert.equal(attrs()['service.version'], TEST_IMAGE_TAGS.lagunaWeb);
  });

  test('alloy reads the Grafana Cloud credentials from <proj>/laguna-web/infra', () => {
    const alloy = container(template, 'alloy');
    for (const key of grafanaKeys) {
      const s = (alloy.Secrets ?? []).find((x) => x.Name === key);
      assert.ok(s, `alloy needs ${key}`);
      const from = JSON.stringify(s.ValueFrom);
      assert.ok(from.includes(`${TEST_PROJECT}/laguna-web/infra`), `${key} from the infra secret`);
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

  test('webAlloy=off drops the collector, its secrets and the OTLP endpoint', () => {
    const { template: off } = synthLagunaWeb({ webAlloy: 'off' });
    const cs = containers(off);
    assert.ok(!cs.some((c) => c.Name === 'alloy'));
    const secrets = cs.flatMap(secretNames);
    assert.ok(!secrets.some((n) => n.startsWith('GRAFANA_CLOUD_')), secrets.join(','));
    assert.ok(!('OTEL_EXPORTER_OTLP_ENDPOINT' in envOf(container(off, 'app'))));
  });
});

describe('EcrStack — laguna-web repo', () => {
  test('laguna-web repo is retained', () => {
    synthEcr().template.hasResource('AWS::ECR::Repository', {
      Properties: Match.objectLike({ RepositoryName: 'laguna-web' }),
      DeletionPolicy: 'Retain',
    });
  });
});

describe('CiStack — laguna release role pushes the web image', () => {
  test('the laguna push role can push to laguna-web', () => {
    const policies = JSON.stringify(synthCi().template.findResources('AWS::IAM::Policy'));
    assert.match(policies, /LagunaWebRepo/);
  });
});

// The backend monorepo splits its releases by tag prefix: `cloud/v*` builds the two cloud
// images (release-cloud.yml), `edge/v*` and `landing/v*` never touch AWS. Only cloud tags
// may assume the push role; a bare `v*` pattern rejects them (`v*` doesn't match `cloud/...`).
describe('CiStack — laguna release role trusts cloud/v* tags only', () => {
  const { template } = synthCi();

  test('the laguna push role trusts refs/tags/cloud/v* of the backend repo', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'gha-laguna-ecr-push',
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Condition: Match.objectLike({
              StringLike: {
                'token.actions.githubusercontent.com:sub':
                  'repo:test-owner/laguna-escondida-backend:ref:refs/tags/cloud/v*',
              },
            }),
          }),
        ]),
      },
    });
  });
});
