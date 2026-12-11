import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Match } from 'aws-cdk-lib/assertions';
import { synthServices } from './support/harness';

describe('ServicesStack — laguna', () => {
  const { template } = synthServices();

  test('runs a single ECS service on FARGATE_SPOT (cost invariant)', () => {
    template.resourceCountIs('AWS::ECS::Service', 1);
    template.hasResourceProperties('AWS::ECS::Service', {
      CapacityProviderStrategy: Match.arrayWith([
        Match.objectLike({ CapacityProvider: 'FARGATE_SPOT', Weight: 1 }),
      ]),
    });
  });

  test('deployment circuit breaker rolls back a bad boot', () => {
    template.hasResourceProperties('AWS::ECS::Service', {
      DeploymentConfiguration: {
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      },
      EnableExecuteCommand: true,
    });
  });

  test('task def is 256 CPU / 1024 MB (tunnel sidecar doubles memory)', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Cpu: '256',
      Memory: '1024',
    });
  });

  test('app container runs cloud mode over SSL and health-checks /api/health', () => {
    // Match.arrayWith is order-sensitive: one single-element arrayWith per var checks
    // presence regardless of the order the container emits them in.
    const appEnvHas = (entry: { Name: string; Value: string }) =>
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({ Name: 'app', Environment: Match.arrayWith([entry]) }),
        ]),
      });

    appEnvHas({ Name: 'APP_MODE', Value: 'cloud' });
    appEnvHas({ Name: 'PORT', Value: '8080' });
    appEnvHas({ Name: 'DB_SSLMODE', Value: 'require' });

    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({
          Name: 'app',
          HealthCheck: Match.objectLike({
            Command: Match.arrayWith([Match.stringLikeRegexp('/api/health')]),
          }),
        }),
      ]),
    });
  });

  test('ships a cloudflared tunnel sidecar alongside the app', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({ Name: 'cloudflared' }),
      ]),
    });
  });

  test('ships a Grafana Alloy telemetry sidecar that is non-essential', () => {
    // A telemetry outage (Alloy crash/OOM) must never take the service down.
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({ Name: 'alloy', Essential: false }),
      ]),
    });
  });

  test('alloy sidecar health-checks its own /-/ready endpoint', () => {
    // The Alloy image has bash but no wget/curl, hence /dev/tcp. Non-essential, so
    // UNHEALTHY is visibility only and never replaces the task.
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({
          Name: 'alloy',
          HealthCheck: Match.objectLike({
            Command: Match.arrayWith([Match.stringLikeRegexp('/-/ready')]),
          }),
        }),
      ]),
    });
  });

  test('cloudflared pins its metrics port so /ready is deterministic', () => {
    // cloudflared is distroless (no ECS health check possible); a fixed --metrics port
    // lets a neighbor container or ECS Exec probe /ready.
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({
          Name: 'cloudflared',
          Command: Match.arrayWith(['--metrics', '127.0.0.1:2000']),
        }),
      ]),
    });
  });

  test('alloy receives the Grafana Cloud token as a secret, never plaintext', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({
          Name: 'alloy',
          Secrets: Match.arrayWith([
            Match.objectLike({ Name: 'GRAFANA_CLOUD_OTLP_TOKEN' }),
          ]),
        }),
      ]),
    });
  });

  test('app is pointed at the alloy sidecar for OTLP export', () => {
    const appEnvHas = (entry: { Name: string; Value: string }) =>
      template.hasResourceProperties('AWS::ECS::TaskDefinition', {
        ContainerDefinitions: Match.arrayWith([
          Match.objectLike({ Name: 'app', Environment: Match.arrayWith([entry]) }),
        ]),
      });

    appEnvHas({ Name: 'OBSERVABILITY_ENABLED', Value: 'true' });
    appEnvHas({ Name: 'OTEL_EXPORTER_OTLP_ENDPOINT', Value: 'http://127.0.0.1:4317' });
  });

  test('DB secret is injected, never inlined as plaintext env', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({
          Name: 'app',
          Secrets: Match.arrayWith([
            Match.objectLike({ Name: 'DB_PASSWORD' }),
          ]),
        }),
      ]),
    });
  });

  test('log group retains one week and is destroyed with the stack', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/ecs/laguna',
      RetentionInDays: 7,
    });
    template.hasResource('AWS::Logs::LogGroup', { DeletionPolicy: 'Delete' });
  });

  test('opens Postgres (5432) from the service to the DB security group', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 5432,
      ToPort: 5432,
    });
  });

  test('registers laguna in Cloud Map for internal DNS', () => {
    template.hasResourceProperties('AWS::ServiceDiscovery::Service', {
      Name: 'laguna',
    });
  });
});


// config.NewConfig(cloud) refuses to boot on the old single-tenant env: the
// organization comes from each caller.
describe('ServicesStack — multi-tenant cloud config', () => {
  const { template } = synthServices();

  const app = (t = template) =>
    (Object.values(t.findResources('AWS::ECS::TaskDefinition'))[0] as any).Properties
      .ContainerDefinitions.find((c: any) => c.Name === 'app');
  const envOf = (t = template): Record<string, string> =>
    Object.fromEntries(app(t).Environment.map((e: any) => [e.Name, e.Value]));
  const secretNames = (t = template): string[] => app(t).Secrets.map((s: any) => s.Name);

  test('ORGANIZATION_ID is not set: the cloud fatals if it is', () => {
    assert.ok(!('ORGANIZATION_ID' in envOf()));
    assert.ok(!secretNames().includes('ORGANIZATION_ID'));
  });

  test('NODE_ID is the cloud id Laguna\'s box derives, so its sync_state stays valid', () => {
    // uuid5(NAMESPACE_URL, "laguna-escondida/node/<laguna org>/cloud")
    assert.equal(envOf().NODE_ID, '45598059-e12e-530c-86b6-758477c4423d');
  });

  test('PUBLIC_API_URL is the tunnel domain, host only (v1.2.8+ fatals without it)', () => {
    // Enrollment hands it to boxes as CLOUD_SYNC_URL and they keep it: must be a domain
    // we own, with no path (the sync clients append /api/sync/...).
    assert.equal(envOf().PUBLIC_API_URL, 'https://api.laguna-escondida.com');
  });

  test('PUBLIC_APP_URL is the web origin, no path (v1.2.11+ fatals without it)', () => {
    // Invitation links are built on it.
    assert.equal(envOf().PUBLIC_APP_URL, 'https://pos.kuentapos.com');
  });

  test('self-serve signup is on, checked against the web image\'s Google client', () => {
    // 'false' closes POST /api/signup/google (404) without a new image.
    assert.equal(envOf().SIGNUP_ENABLED, 'true');
    // Must equal NEXT_PUBLIC_GOOGLE_CLIENT_ID baked into laguna-web: it is the token audience.
    assert.equal(
      envOf().GOOGLE_CLIENT_ID,
      '2394278032-irsvfupi22nd0mtcn0ae4nc903ccfl4n.apps.googleusercontent.com',
    );
  });

  test('relayed edge telemetry lands in Laguna\'s tenant (required with the forward URL)', () => {
    assert.equal(envOf().TELEMETRY_TENANT_ID, 'bb0cad3e-be13-4bad-9a37-bba9525bfece');
  });

  test('no tenant id without the relay', () => {
    const { template: noAlloy } = synthServices({ lagunaAlloy: 'off' });
    assert.ok(!('TELEMETRY_TENANT_ID' in envOf(noAlloy)));
  });

  test('invoice prefixes are per-organization rows now, not env', () => {
    assert.ok(!secretNames().includes('ELECTRONIC_INVOICE_PREFIX'));
    assert.ok(!secretNames().includes('SUPPORT_DOCUMENT_PREFIX'));
  });
});

describe('ServicesStack — edge telemetry relay', () => {
  const { template } = synthServices();

  // ALLOY_CONFIG is a plain (untokenized) string, so it can be asserted directly,
  // including the NEGATIVE checks `Match` can't express.
  const alloyConfig = (): string => {
    const taskDef = Object.values(
      template.findResources('AWS::ECS::TaskDefinition'),
    )[0] as any;
    const alloy = taskDef.Properties.ContainerDefinitions.find(
      (c: any) => c.Name === 'alloy',
    );
    assert.ok(alloy, 'no alloy container in the task definition');
    const cfg = alloy.Environment.find((e: any) => e.Name === 'ALLOY_CONFIG');
    assert.ok(cfg, 'alloy container has no ALLOY_CONFIG env var');
    return cfg.Value as string;
  };

  // Strip comments first: the alloy file's prose names "0.0.0.0" and "4318" to explain
  // their absence. `//` only counts at line start or after whitespace, so `https://` survives.
  const alloyDirectives = (): string =>
    alloyConfig()
      .split('\n')
      .map((line) => line.replace(/(^|\s)\/\/.*$/, ''))
      .join('\n');

  const appEnv = (t = template): Array<{ Name: string; Value: string }> => {
    const taskDef = Object.values(
      t.findResources('AWS::ECS::TaskDefinition'),
    )[0] as any;
    return taskDef.Properties.ContainerDefinitions.find(
      (c: any) => c.Name === 'app',
    ).Environment;
  };

  test('app forwards relayed edge telemetry to the sidecar over loopback', () => {
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({
          Name: 'app',
          Environment: Match.arrayWith([
            { Name: 'TELEMETRY_FORWARD_URL', Value: 'http://127.0.0.1:4319' },
          ]),
        }),
      ]),
    });
  });

  test('forward URL is unset when the alloy sidecar is switched off', () => {
    // With the sidecar off, advertised ingest routes would forward into a void: every
    // edge POST 502s and the boxes spin on retry.
    const { template: noAlloy } = synthServices({ lagunaAlloy: 'off' });
    const names = appEnv(noAlloy).map((e) => e.Name);
    assert.ok(
      !names.includes('TELEMETRY_FORWARD_URL'),
      'TELEMETRY_FORWARD_URL must not be set when alloy is off',
    );
  });

  test('relay receiver binds loopback only, never the task ENI', () => {
    // The task runs in a PUBLIC subnet with a public IP, so loopback binding is
    // the only thing keeping the unauthenticated relay port off the internet.
    const cfg = alloyDirectives();
    assert.match(cfg, /127\.0\.0\.1:4319/);
    assert.doesNotMatch(cfg, /0\.0\.0\.0/);
  });

  test('app OTLP receiver is gRPC-only, so 4318 cannot be mistaken for the relay', () => {
    // The app exports over gRPC (:4317). An HTTP door on :4318 would accept a mistyped
    // TELEMETRY_FORWARD_URL and silently route edge telemetry through the cloud pipeline.
    assert.doesNotMatch(alloyDirectives(), /4318/);
  });

  test('relay owns its exporter so an edge burst cannot evict app telemetry', () => {
    // A shared exporter means one queue and backoff for both pipelines, so an edge
    // burst would starve the cloud service's own telemetry.
    assert.match(alloyDirectives(), /otelcol\.exporter\.otlphttp "edge_relay"/);
  });

  test('queues are bounded and retry never gives up on a Grafana outage', () => {
    // The exporter default (max_elapsed_time ~5m) drops data in an outage; "0s" retries
    // forever and the bounded queue caps the growth.
    const cfg = alloyDirectives();
    assert.match(cfg, /queue_size\s*=/);
    assert.match(cfg, /max_elapsed_time\s*=\s*"0s"/);
  });

  test('alloy stays hard-capped at 256 MiB inside the 1024 MiB task', () => {
    // Deliberately no memory bump for the relay: the cap forces the bounded queue and
    // memory limiter, and keeps Alloy from starving the app.
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Memory: '1024',
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({ Name: 'alloy', Memory: 256 }),
      ]),
    });
  });

  test('a memory limiter refuses data instead of letting the sidecar OOM', () => {
    // Non-essential Alloy dies silently on OOM and edge forwards get refused; refusing at
    // the receiver pushes back to the edge (which has its own disk buffer) instead.
    assert.match(alloyDirectives(), /otelcol\.processor\.memory_limiter/);
  });
});

describe('ServicesStack — customer MCP sidecar', () => {
  const { template } = synthServices();

  type Container = {
    Name: string;
    Image?: unknown;
    Command?: string[];
    Essential?: boolean;
    Memory?: number;
    PortMappings?: Array<{ ContainerPort: number }>;
    Environment?: Array<{ Name: string; Value: unknown }>;
    Secrets?: Array<{ Name: string }>;
    HealthCheck?: { Command: string[] };
  };
  const containers = (t = template): Container[] =>
    (Object.values(t.findResources('AWS::ECS::TaskDefinition'))[0] as any).Properties
      .ContainerDefinitions;
  const mcp = (): Container => {
    const c = containers().find((x) => x.Name === 'mcp-customer');
    assert.ok(c, 'no mcp-customer container in the task definition');
    return c;
  };
  const env = (c: Container) =>
    Object.fromEntries((c.Environment ?? []).map((e) => [e.Name, e.Value]));

  test('runs the backend image as ./mcp-server, same release as the app', () => {
    const app = containers().find((x) => x.Name === 'app')!;
    assert.deepEqual(JSON.stringify(mcp().Image), JSON.stringify(app.Image));
    assert.deepEqual(mcp().Command, ['./mcp-server']);
  });

  test('serves only the customer toolset, against the backend over loopback', () => {
    const e = env(mcp());
    assert.equal(e.MCP_TOOLSET, 'customer');
    assert.equal(e.LAGUNA_API_URL, 'http://127.0.0.1:8080');
    assert.equal(e.MCP_ADDR, ':8090');
    assert.deepEqual(mcp().PortMappings?.map((p) => p.ContainerPort), [8090]);
  });

  test('holds no identity: each caller brings its organization API key', () => {
    // The customer toolset never signs in: the agent's `Bearer lgk_…` is forwarded and
    // the backend decides the organization.
    assert.deepEqual(mcp().Secrets ?? [], []);
    for (const name of ['LAGUNA_USERNAME', 'LAGUNA_EMAIL', 'LAGUNA_PASSWORD', 'MCP_AUTH_TOKEN', 'LAGUNA_ADMIN_API_KEY']) {
      assert.ok(!(name in env(mcp())), `${name} must not be set`);
    }
  });

  test('is non-essential and capped, so it can never take laguna down', () => {
    assert.equal(mcp().Essential, false);
    assert.equal(mcp().Memory, 128);
    template.hasResourceProperties('AWS::ECS::TaskDefinition', { Memory: '1024' });
  });

  test('health-checks its own /health with wget (alpine image)', () => {
    assert.match(mcp().HealthCheck!.Command.join(' '), /wget .*localhost:8090\/health/);
  });

  test('no 8090 ingress in this stack: the consumer opens it (MarketingStack)', () => {
    const rules = Object.values(template.findResources('AWS::EC2::SecurityGroupIngress'));
    assert.ok(!rules.some((r: any) => r.Properties.FromPort === 8090));
  });

  test('lagunaMcp=off drops the sidecar', () => {
    const { template: off } = synthServices({ lagunaMcp: 'off' });
    assert.ok(!containers(off).some((c) => c.Name === 'mcp-customer'));
  });
});

// Unset, each is silently off: integrations show "no están habilitadas" and no
// marketing events are recorded or sent.
describe('ServicesStack — integrations, notifications and marketing events', () => {
  const { template } = synthServices();

  const app = (t = template) =>
    (Object.values(t.findResources('AWS::ECS::TaskDefinition'))[0] as any).Properties
      .ContainerDefinitions.find((c: any) => c.Name === 'app');
  const envOf = (t = template): Record<string, unknown> =>
    Object.fromEntries(app(t).Environment.map((e: any) => [e.Name, e.Value]));
  const secretNames = (t = template): string[] => app(t).Secrets.map((s: any) => s.Name);
  const literal = (v: unknown): string =>
    typeof v === 'string'
      ? v
      : JSON.stringify(v).replace(/\{"Fn::ImportValue":"[^"]*"\}/g, '<token>');

  test('both sealing keys are secrets, never plaintext env', () => {
    for (const name of ['INTEGRATION_SECRETS_KEY', 'NOTIFICATION_SECRETS_KEY']) {
      assert.ok(secretNames().includes(name), `${name} should be injected as a secret`);
      assert.ok(!(name in envOf()), `${name} must not be plaintext env`);
    }
  });

  test('events go to whatsapp-agent over its Cloud Map name, base URL only', () => {
    // The backend appends /backend/events itself; a trailing path or slash would double it.
    assert.match(literal(envOf().MARKETING_APP_EVENTS_URL), /^http:\/\/whatsapp-agent\.[^/:]+(\.[^/:]+)*:8080$/);
  });

  test('no per-organization events secret in env: it is the marketing_app integration now', () => {
    assert.ok(!Object.keys(envOf()).some((n) => n.startsWith('MARKETING_APP_EVENTS_SECRET_')));
    assert.ok(!secretNames().some((n) => n.startsWith('MARKETING_APP_EVENTS_SECRET_')));
  });

  test('task role cannot read Secrets Manager (CDN key arrives via the execution role)', () => {
    // The execution role injects CDN_PRIVATE_KEY at start; a task-role grant would let
    // every container (incl. the Docker Hub sidecars) fetch the signing key at any time.
    const taskRolePolicies = Object.entries(template.findResources('AWS::IAM::Policy')).filter(
      ([id]) => id.includes('TaskRole'),
    );
    assert.ok(taskRolePolicies.length > 0, 'expected a task role policy');
    for (const [id, p] of taskRolePolicies) {
      for (const s of (p as any).Properties.PolicyDocument.Statement) {
        const actions: string[] = [].concat(s.Action);
        assert.ok(
          !actions.some((a) => a.startsWith('secretsmanager:')),
          `${id} grants ${actions.join(',')}`,
        );
      }
    }
  });

  test('lagunaMarketingEvents=off drops the events URL', () => {
    const { template: off } = synthServices({ lagunaMarketingEvents: 'off' });
    assert.ok(!('MARKETING_APP_EVENTS_URL' in envOf(off)));
  });
});

describe('ServicesStack — database monitoring', () => {
  const containers = (t: ReturnType<typeof synthServices>['template']) =>
    (Object.values(t.findResources('AWS::ECS::TaskDefinition'))[0] as any).Properties
      .ContainerDefinitions as any[];
  const secretNames = (c: any): string[] => (c?.Secrets ?? []).map((s: any) => s.Name);
  const alloyConfig = (t: ReturnType<typeof synthServices>['template']): string =>
    containers(t)
      .find((c) => c.Name === 'alloy')
      .Environment.find((e: any) => e.Name === 'ALLOY_CONFIG').Value;

  const { template } = synthServices();

  test('alloy gets PG_MONITOR_DSN from the laguna infra secret', () => {
    const alloy = containers(template).find((c) => c.Name === 'alloy');
    const dsn = (alloy.Secrets ?? []).find((s: any) => s.Name === 'PG_MONITOR_DSN');
    assert.ok(dsn, 'alloy has no PG_MONITOR_DSN secret');
    // ValueFrom is an Fn::Join of the secret ARN + ":PG_MONITOR_DSN::".
    const ref = JSON.stringify(dsn.ValueFrom);
    assert.match(ref, /laguna\/infra/);
    assert.match(ref, /:PG_MONITOR_DSN::/);
  });

  test('the app container never receives the monitoring DSN', () => {
    const app = containers(template).find((c) => c.Name === 'app');
    assert.ok(!secretNames(app).includes('PG_MONITOR_DSN'));
  });

  test('alloy config exports postgres metrics into the app pipeline, never the edge relay', () => {
    const cfg = alloyConfig(template);
    assert.match(cfg, /prometheus\.exporter\.postgres "rds"/);
    assert.match(cfg, /data_source_names\s*=\s*\[sys\.env\("PG_MONITOR_DSN"\)\]/);
    const scrape = cfg.slice(cfg.indexOf('prometheus.scrape "postgres"'));
    assert.match(scrape, /forward_to\s*=\s*\[otelcol\.receiver\.prometheus\.app\.receiver\]/);
    assert.ok(!/edge_relay/.test(scrape.split('\n}')[0]), 'postgres scrape must not feed the edge relay');
  });

  test('-c lagunaPgMonitor=off drops the DSN and the exporter', () => {
    const { template: off } = synthServices({ lagunaPgMonitor: 'off' });
    const alloy = containers(off).find((c) => c.Name === 'alloy');
    assert.ok(!secretNames(alloy).includes('PG_MONITOR_DSN'));
    assert.ok(!/prometheus\.exporter\.postgres/.test(alloyConfig(off)));
  });

  test('-c lagunaAlloy=off drops it with the sidecar', () => {
    const { template: off } = synthServices({ lagunaAlloy: 'off' });
    for (const c of containers(off)) assert.ok(!secretNames(c).includes('PG_MONITOR_DSN'), c.Name);
  });
});
