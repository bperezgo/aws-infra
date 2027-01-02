# aws-infra — agent & contributor guide

AWS CDK (TypeScript) app that provisions the infrastructure for the laguna backend and
related services. Deliberately **cost-optimized** and **release-driven**. Read this before
changing infra — several "odd" choices are intentional and enforced.

## Commands

| Command | What |
|---|---|
| `pnpm test` | CDK assertion tests (`node:test`, offline, ~1s) |
| `pnpm test:watch` | the inner dev loop — keep it running |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm synth` | synth all stacks (needs AWS env/creds for Tailscale) |
| `pnpm diff` / `pnpm deploy` | against real AWS |
| `pnpm obs:up` / `obs:down` / `smoke` | local observability harness (see `observability/`) |

## The harness (how work flows)

1. State the change as a **red assertion test first** (`test/*.test.ts`) — that's the spec.
2. Write the CDK; `pnpm test:watch` turns it green.
3. `git commit` runs `.githooks/pre-commit`: **typecheck → test → offline synth**. Synth
   runs the **Guardrails** aspect, so a rule violation blocks the commit.
4. PR → `.github/workflows/ci.yml` re-runs the same rungs (keyless). Keep `main` branch-protected.
5. `pnpm deploy` is manual.

Bypass the hook only in emergencies: `git commit --no-verify`.

**Agents: never `git commit` (or push) until the user explicitly says to.** Leave changes
uncommitted in the working tree so they can be reviewed with `git diff` first; when the
work is done, summarize what changed and ask. Approval covers that one commit only.

## Code style: self-explaining code, minimal comments

The code should be readable on its own. Express intent through names (constants,
variables, helpers, context flags), not prose.

- **Don't add a comment that restates the code** (`// Grant laguna DB access` above
  `grantConnect`), section banners (`// --- Laguna ---`), or history/changelog notes
  ("Phase 1", "since v1.2.8", "was Netlify"): git log and `docs/` hold those.
- **Don't add unnecessary code** either: no speculative options, unused props, or
  defensive branches for cases that can't happen.
- **Do comment the non-obvious *why*** in one or two lines: an AWS/ECS gotcha, a
  hard external constraint, or a value whose reason can't be named (e.g. "RDS
  defaults `rds.force_ssl=1`", "SG descriptions reject `>`").
- Runbooks (create-secret commands, deploy order) belong in this file or `docs/`, not
  in stack code. Assertion test names already say what they check; don't repeat it
  in a comment.

## Rules the Guardrails aspect enforces (`lib/aspects/guardrails.ts`)

These fail `cdk synth` app-wide — write compliant code the first time:

- **No NAT gateways.** Use VPC endpoints. (`network-stack.ts`)
- **Stateful resources** (S3, RDS, ECR, EFS) must set `RemovalPolicy.RETAIN` or `SNAPSHOT`.
- **S3 buckets**: block ALL public access + server-side encryption.
- **RDS**: `storageEncrypted: true`.

When you add a *specific* invariant you care about, also add an **assertion test** for it —
the aspect is the broad net; assertions pin the details.

## Conventions

- **Config is validated, no silent defaults.** All input flows through `lib/config` (zod).
  `projectName`/`env`/`githubOwner` come from `cdk.json` context; `account`/`region` from env.
- **Release-driven images.** Container tags live in `image-tags.json` (validated: `vX.Y.Z`,
  never `latest`). Bump the file + redeploy to roll a service.
- **Secrets never in the template.** Reference Secrets Manager by name (`fromSecretNameV2`);
  never inline secret *values* as env. App/infra secrets are created out-of-band.
- **New ECS service** → use the `EcsService` construct (`lib/constructs/ecs-service.ts`),
  add its ECR repo to `EcrStack`, add the image tag to `image-tags.json`. Fargate **Spot**
  is the default. Cross-stack SG ingress is added on a re-imported SG handle so the rule
  lands in the consuming stack (avoids cycles) — follow the laguna pattern.
- **Every stack is tagged** `Project`/`Environment`/`ManagedBy`/`Service` in `bin/app.ts`.

## Gotchas

- **`Match.arrayWith` is order-sensitive.** For "contains X" checks use a single-element
  `arrayWith` (see the env-var assertions in `test/services-stack.test.ts`).
- **Fargate CPU/memory come in fixed pairs.** The tunnel sidecar doubles memory (512→1024).
- **Offline synth** (hook/CI) uses account `123456789012` (its AZs are cached in
  `cdk.context.json`) and `-c tailscaleAuthKeyArn=` to skip the one stack needing a live lookup.
- **Distroless images** (whatsapp-agent, cloudflared) have no shell/wget — give
  `EcsService` an exec-form `healthCheckCommand` (the binary probing itself) or the
  CMD-SHELL check fails every deploy. Without any check, keep `cloudMap: false`: a
  Cloud Map instance only turns healthy via a health check, and ECS (so
  CloudFormation) waits on it — a 3h hang, then rollback.
- **marketing-app migrations run before the service rolls**: bump tag → deploy
  `-dbadmin` → `scripts/db/migrate-marketing.sh` → `scripts/db/catalog-import.sh -dry-run`
  → `scripts/db/catalog-import.sh` → deploy `-marketing`. The ops console
  (`-console`, its own `consoleApi` tag) follows the same rule: migrate first. The
  catalog import (agent-catalog D14) is mandatory and idempotent; it uses the
  `catalog-import` image at the `whatsappAgent` tag and connects as the owner.
- **laguna's UI runs here** (`-web` stack, `laguna-web` ECR repo, `lagunaWeb` tag; was Netlify).
  Same `v*` release tag as laguna, own key. It only calls laguna server-side over Cloud Map
  (`NEXT_PUBLIC_API_URL` is a runtime env, not inlined for the browser). Deploy `-services`
  first when a release changes the API, then `-web`. Own tunnel + `<proj>/laguna-web/infra`.
- **Tailscale stack is opt-in** via `tailscaleAuthKeyArn` context; it needs an SSM AMI lookup.
- **Alerting lives in Grafana, not CloudWatch.** Don't add CloudWatch alarms: add a rule to
  `observability/grafana/alert-rules.json` (`severity` `page`|`warning`, required) and run
  `scripts/grafana-alerts.sh`. The `-monitoring` stack only holds the ECS lifecycle log and
  Grafana's read-only role (opt-in: `grafanaAwsAccountId` + `grafanaExternalId`).
- **Cost stack is opt-in** via `-c alertEmail=…` (public repo: never commit it); offline
  synth/CI have no cost stack, and that's expected.
- **`PG_MONITOR_DSN` must exist in `<proj>/laguna/infra`** before deploying `-services` or
  `-dbadmin` — ECS injects every secret at task start, even for the non-essential Alloy
  sidecar. Escape hatch: `-c lagunaPgMonitor=off`.
- **`GRAFANA_CLOUD_OTLP_{ENDPOINT,USER,TOKEN}` must exist in `<proj>/console-api/infra`
  and `<proj>/laguna-web/infra`** before deploying `-console` / `-web`: their Alloy
  sidecars read them, and a missing key stops the whole task at start. Escape hatches:
  `-c consoleAlloy=off` / `-c webAlloy=off` (drop sidecar, keys and OTLP env together).
- **`VIDEO_R2_{ACCOUNT_ID,ACCESS_KEY_ID,SECRET_ACCESS_KEY,BUCKET}` must exist in
  `<proj>/console-api/app`** before deploying `-console` (Video Studio's media in Cloudflare
  R2): a missing key stops the task at start, and a partial set fails at boot. Escape hatch:
  `-c videoMedia=off` drops all four (media answers 503, records keep working).
- **`TIKTOK_CLIENT_{KEY,SECRET}` must exist in `<proj>/whatsapp-agent/app` and
  `<proj>/console-api/app`** (same values) before `tiktok` in `cdk.json` goes to `on`: a missing
  key stops both tasks at start. Deploy `-marketing` before `-console`, so the agent's webhook is up
  before an account can be connected. Then register the webhook (marketing-app,
  `docs/tiktok-dm-channel.md`, "Ponerlo en marcha").
- **Staff videos are converted by the `video-converter` Lambda** (in `-marketing`; container
  image at the `whatsappAgent` tag, own `video-converter` ECR repo). Deploy `-ecr` and `-ci`
  first, and `-marketing` only for a release whose ECR already has `video-converter:<tag>`
  (else the Lambda create fails and the stack rolls back). Bucket `<proj>-media-<account>`
  lives in `-data`: deploy `-data` before `-marketing`, and `-marketing` before `-console`.
  Escape hatches: `-c staffVideo=off` drops the function and sets `MEDIA_VIDEO=off` on both
  services; `-c staffMedia=off` drops `MEDIA_*` env and the S3 grants (video off too). The
  bucket and its files stay.
- **New OTLP/HTTP service → reuse `observability/alloy/otlp-forward.alloy`** via
  `otlpForwardAlloyConfig()` (`lib/alloy-config.ts`); don't copy it. Comments are
  stripped at render time, so only directive edits change a task definition (and the
  whatsapp-agent fixtures in `test/fixtures/` pin those).
- Docs under `docs/` are kept local — don't commit them.

## Not enabled (on purpose)

`cdk-nag` is **not** wired: its AwsSolutions pack flags the intentional cost tradeoffs
(single-AZ RDS, public-subnet tasks, no WAF) and would need a large suppression file. The
custom Guardrails aspect covers the rules that actually matter here. Add cdk-nag later behind
a context flag if a prod/compliance environment needs it.
