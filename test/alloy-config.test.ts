import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { otlpForwardAlloyConfig } from '../lib/alloy-config';

// The shared OTLP/HTTP forwarder used by whatsapp-agent, console-api and
// laguna-web. Without Langfuse it is the config console-api and laguna-web run.

describe('otlpForwardAlloyConfig — without Langfuse', () => {
  const cfg = otlpForwardAlloyConfig({ langfuse: false });

  test('binds its OTLP receiver to loopback 127.0.0.1:4318 only', () => {
    const endpoints = [...cfg.matchAll(/endpoint\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(endpoints, ['127.0.0.1:4318']);
    assert.ok(!cfg.includes('0.0.0.0'), 'no receiver may listen on 0.0.0.0');
  });

  test('has no Langfuse branch and no leftover marker', () => {
    assert.doesNotMatch(cfg, /langfuse/i);
    assert.ok(!cfg.includes('LANGFUSE_TRACES'));
  });

  test('exports to Grafana Cloud with credentials read from env only', () => {
    for (const k of ['GRAFANA_CLOUD_OTLP_ENDPOINT', 'GRAFANA_CLOUD_OTLP_USER', 'GRAFANA_CLOUD_OTLP_TOKEN']) {
      assert.ok(cfg.includes(`sys.env("${k}")`), `reads ${k} from env`);
    }
  });

  test('carries no comments', () => {
    assert.doesNotMatch(cfg, /^\s*\/\//m);
  });
});
