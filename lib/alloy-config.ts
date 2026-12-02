import * as fs from 'fs';
import * as path from 'path';

const ALLOY_DIR = path.join(__dirname, '..', 'observability', 'alloy');
const LANGFUSE_MARKER = '/*LANGFUSE_TRACES*/';

/**
 * The `deployment.environment.name` every OTLP service reports, not the cdk.json
 * `env` (which only names the stacks): this deployment serves real customers.
 */
export const TELEMETRY_ENV = 'production';

/**
 * Drops full-line `//` comments and the blank runs they leave, so the rendered
 * ALLOY_CONFIG (and so the task definition) only changes when a directive does.
 * The .alloy files carry no trailing comments: a `//` inside a string must survive.
 */
export function stripAlloyComments(config: string): string {
  return (
    config
      .split('\n')
      .filter((line) => !/^\s*\/\//.test(line))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim() + '\n'
  );
}

/**
 * The shared OTLP/HTTP forwarder (otlp-forward.alloy): loopback receiver on
 * 127.0.0.1:4318, memory limiter, batch, Grafana Cloud. With `langfuse`, the
 * whatsapp-agent Langfuse trace branch is appended and wired into the trace
 * fan-out. Throws if the marker that wires it in is missing, so an edit to the
 * base file can't silently drop Langfuse.
 */
export function otlpForwardAlloyConfig({ langfuse }: { langfuse: boolean }): string {
  const base = fs.readFileSync(path.join(ALLOY_DIR, 'otlp-forward.alloy'), 'utf8');
  if (!base.includes(LANGFUSE_MARKER)) {
    throw new Error(`otlp-forward.alloy lost its ${LANGFUSE_MARKER} marker`);
  }
  if (!langfuse) return stripAlloyComments(base.replace(LANGFUSE_MARKER, ''));
  const branch = fs.readFileSync(path.join(ALLOY_DIR, 'whatsapp-agent-langfuse.alloy'), 'utf8');
  return stripAlloyComments(
    base.replace(LANGFUSE_MARKER, ', otelcol.processor.transform.langfuse.input') +
      '\n' +
      branch,
  );
}
