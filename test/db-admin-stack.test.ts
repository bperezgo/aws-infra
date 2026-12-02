import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { synthDbAdmin } from './support/harness';

// The db-admin task is the only thing that sets database role passwords; each
// password reaches it from Secrets Manager as an env var, never a file or the CLI.

type ContainerDef = {
  Name: string;
  Secrets?: Array<{ Name: string; ValueFrom: unknown }>;
};

describe('DbAdminStack — personal login role', () => {
  const { template } = synthDbAdmin();

  const admin = (): ContainerDef => {
    const c = Object.values(template.findResources('AWS::ECS::TaskDefinition'))
      .flatMap((td) => (td as any).Properties.ContainerDefinitions as ContainerDef[])
      .find((x) => x.Name === 'dbadmin');
    assert.ok(c, 'no dbadmin container');
    return c;
  };

  test('admin task reads the personal role password from its own secret', () => {
    const s = (admin().Secrets ?? []).find((x) => x.Name === 'PERSONAL_DB_PASSWORD');
    assert.ok(s, 'PERSONAL_DB_PASSWORD not injected');
    const from = JSON.stringify(s.ValueFrom);
    assert.match(from, /:secret:bryan-test\/db\/personal/);
    assert.match(from, /:DB_PASSWORD::/);
  });
});

// grafana-ops-baseline: create-monitor-role.sql sets pg_monitor_ro's password
// from the SAME DSN Alloy connects with, so the two can never disagree.
describe('DbAdminStack — monitoring role', () => {
  const { template } = synthDbAdmin();

  test('admin task reads PG_MONITOR_DSN from the laguna infra secret', () => {
    const c = Object.values(template.findResources('AWS::ECS::TaskDefinition'))
      .flatMap((td) => (td as any).Properties.ContainerDefinitions as ContainerDef[])
      .find((x) => x.Name === 'dbadmin');
    const s = (c?.Secrets ?? []).find((x) => x.Name === 'PG_MONITOR_DSN');
    assert.ok(s, 'PG_MONITOR_DSN not injected');
    const from = JSON.stringify(s.ValueFrom);
    assert.match(from, /:secret:bryan-test\/laguna\/infra/);
    assert.match(from, /:PG_MONITOR_DSN::/);
  });
});

// agent-catalog D14: the catalog import is a one-off task run after migrations
// and before the services roll, from the release's catalog-import image.
describe('DbAdminStack — marketing catalog import', () => {
  const { template } = synthDbAdmin();

  type ImportDef = ContainerDef & {
    Image: unknown;
    Command?: string[];
    Environment?: Array<{ Name: string; Value: unknown }>;
    HealthCheck?: unknown;
  };
  const importer = (): ImportDef => {
    const c = Object.values(template.findResources('AWS::ECS::TaskDefinition'))
      .flatMap((td) => (td as any).Properties.ContainerDefinitions as ImportDef[])
      .find((x) => x.Name === 'catalog-import');
    assert.ok(c, 'no catalog-import container');
    return c;
  };

  test('runs the catalog-import image at the whatsappAgent release tag', () => {
    const image = JSON.stringify(importer().Image);
    assert.match(image, /CatalogImportRepo/);
    assert.match(image, /:v\d+\.\d+\.\d+"?/);
  });

  test('keeps the image entrypoint: no command override baked in', () => {
    assert.equal(importer().Command, undefined);
    assert.equal(importer().HealthCheck, undefined);
  });

  test('connects as the marketing owner, password from its own secret', () => {
    const env = importer().Environment ?? [];
    const url = JSON.stringify(env.find((e) => e.Name === 'DATABASE_URL')?.Value);
    assert.match(url, /postgres:\/\/marketing_owner@/);
    assert.match(url, /sslmode=require/);
    assert.doesNotMatch(url, /marketing_owner:/, 'password must not be in the URL');
    const s = (importer().Secrets ?? []).find((x) => x.Name === 'PGPASSWORD');
    assert.ok(s, 'PGPASSWORD not injected');
    assert.match(JSON.stringify(s.ValueFrom), /:secret:bryan-test\/marketing\/db-owner/);
  });

  test('exports the task def ARN for scripts/db/catalog-import.sh', () => {
    assert.ok(template.findOutputs('MarketingCatalogImportTaskDefArn'));
    assert.equal(Object.keys(template.findOutputs('MarketingCatalogImportTaskDefArn')).length, 1);
  });
});
