import { z } from 'zod';

// CFN allows up to ~128 chars but stack/resource names get suffixes.
// Lowercase + hyphen keeps everything (S3, ECR, Cloud Map) happy.
const projectNamePattern = /^[a-z][a-z0-9-]{2,30}$/;

// Loose-semver: v1.2.3 or v1.2.3-rc1. Forces release-tag discipline.
// Reject "latest" outright — release-driven means no moving pointers.
const releaseTagPattern = /^v\d+\.\d+\.\d+(-[a-z0-9.]+)?$/;

export const EnvironmentSchema = z.enum(['dev', 'staging', 'prod']);

export const AppConfigSchema = z.object({
  projectName: z
    .string()
    .regex(projectNamePattern, 'must be lowercase, start with a letter, 3-31 chars, hyphens allowed'),
  environment: EnvironmentSchema,
  account: z.string().regex(/^\d{12}$/, 'must be a 12-digit AWS account ID'),
  region: z.string().min(1, 'must not be empty (e.g. us-east-1)'),
  githubOwner: z.string().min(1, 'must not be empty'),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;
export type Environment = z.infer<typeof EnvironmentSchema>;

export const ImageTagsSchema = z.object({
  laguna: z
    .string()
    .regex(releaseTagPattern, 'must match vX.Y.Z (release tag) — "latest" not allowed'),
  // laguna's operations UI image (laguna-escondida-backend/frontend). Released by
  // the same v* tag as the backend, but its own key so the UI rolls on its own.
  lagunaWeb: z
    .string()
    .regex(releaseTagPattern, 'must match vX.Y.Z (release tag) — "latest" not allowed'),
  // marketing-app release. One tag for both of its images (whatsapp-agent and
  // marketing-migrations) so the migrations that run always match the service.
  whatsappAgent: z
    .string()
    .regex(releaseTagPattern, 'must match vX.Y.Z (release tag) — "latest" not allowed'),
  // marketing-app's console-api image (it bundles console-web). Same release tags
  // as whatsappAgent, but its own key so the console rolls without the agent.
  // Never ahead of the schema the migrate task has applied: it refuses to boot.
  consoleApi: z
    .string()
    .regex(releaseTagPattern, 'must match vX.Y.Z (release tag) — "latest" not allowed'),
  // Third-party sidecar (cloudflared) uses calendar versioning (YYYY.M.P) that
  // we don't control, so no strict pattern — just a non-empty tag. A wrong tag
  // fails loudly at image pull, and the point is only to avoid the moving
  // "latest" pointer that silently re-pulls on every task placement.
  cloudflared: z.string().min(1, 'must not be empty (e.g. "2026.7.1") — avoid "latest"'),
  // Grafana Alloy telemetry sidecar (grafana/alloy on Docker Hub). Third-party
  // image we don't control, so loose like cloudflared — just a pinned, non-empty
  // tag (e.g. "v1.18.1") so a spot reclaim / restart never re-pulls a new "latest".
  alloy: z.string().min(1, 'must not be empty (e.g. "v1.18.1") — avoid "latest"'),
});

export type ImageTags = z.infer<typeof ImageTagsSchema>;

// ── Optional ops context (grafana-ops-baseline) ─────────────────────────────────
// Deploy-time only: the repo is public, so these never go in cdk.json. Absent (or
// passed empty, as `-c key=` does) means the feature is off — that is the opt-in,
// not a silent default. A half-supplied or malformed value fails synth.
const PLACEHOLDER_ALERT_EMAIL = 'alerts@example.com';

const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === '' || v === null ? undefined : v), schema.optional());

export const OpsConfigSchema = z
  .object({
    grafanaAwsAccountId: optional(z.string().regex(/^\d{12}$/, 'must be a 12-digit AWS account ID')),
    grafanaExternalId: optional(z.string().min(1)),
    alertEmail: optional(
      z
        .string()
        .email('must be a valid email address')
        .refine((v) => v !== PLACEHOLDER_ALERT_EMAIL, 'is the scrubbed placeholder; a real address is required'),
    ),
  })
  .superRefine((v, ctx) => {
    if (v.grafanaAwsAccountId && !v.grafanaExternalId) {
      ctx.addIssue({ code: 'custom', path: ['grafanaExternalId'], message: 'required when grafanaAwsAccountId is set' });
    }
    if (v.grafanaExternalId && !v.grafanaAwsAccountId) {
      ctx.addIssue({ code: 'custom', path: ['grafanaAwsAccountId'], message: 'required when grafanaExternalId is set' });
    }
  })
  .transform((v) => ({
    grafana:
      v.grafanaAwsAccountId && v.grafanaExternalId
        ? { awsAccountId: v.grafanaAwsAccountId, externalId: v.grafanaExternalId }
        : undefined,
    alertEmail: v.alertEmail,
  }));

export type OpsConfig = z.output<typeof OpsConfigSchema>;
