import { z } from 'zod';

// Short and lowercase: derived names get suffixes and must suit S3, ECR and Cloud Map.
const projectNamePattern = /^[a-z][a-z0-9-]{2,30}$/;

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
  lagunaWeb: z
    .string()
    .regex(releaseTagPattern, 'must match vX.Y.Z (release tag) — "latest" not allowed'),
  // Also tags marketing-migrations, so the migrations always match the service.
  whatsappAgent: z
    .string()
    .regex(releaseTagPattern, 'must match vX.Y.Z (release tag) — "latest" not allowed'),
  // Never ahead of the applied schema: console-api refuses to boot.
  consoleApi: z
    .string()
    .regex(releaseTagPattern, 'must match vX.Y.Z (release tag) — "latest" not allowed'),
  // Third-party tags (calendar versioning) get no strict pattern; a wrong one fails at pull.
  cloudflared: z.string().min(1, 'must not be empty (e.g. "2026.7.1") — avoid "latest"'),
  alloy: z.string().min(1, 'must not be empty (e.g. "v1.18.1") — avoid "latest"'),
});

export type ImageTags = z.infer<typeof ImageTagsSchema>;

// Deploy-time only (public repo). Absent or empty (`-c key=`) means off; half-supplied fails synth.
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
