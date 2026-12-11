import * as fs from 'fs';
import * as path from 'path';

const ALLOY_DIR = path.join(__dirname, '..', 'observability', 'alloy');
const LANGFUSE_MARKER = '/*LANGFUSE_TRACES*/';

/** Not the cdk.json `env` (which only names stacks): this deployment serves real customers. */
export const TELEMETRY_ENV = 'production';

/**
 * So the task definition only changes when a directive does. Full-line only:
 * a `//` inside a string must survive.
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

/** Throws on a missing marker so an edit to the base file can't silently drop Langfuse. */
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
