#!/usr/bin/env bash
#
# Apply the ops alerting setup (grafana-ops-baseline) to Grafana Cloud from the
# files in observability/grafana/:
#   alert-rules.json         -> Grafana-managed alert rules (folder "Ops baseline")
#   notification-policy.json -> the notification policy tree (page -> IRM, warning -> email)
#   synthetic-checks.json    -> Synthetic Monitoring HTTP checks
# plus an "ops-email" email contact point. CDK does not manage Grafana, so this is
# a script; it is idempotent (rule groups PUT whole, contact point and checks
# upserted by uid/job), so re-run it after every change to those files. Rules it
# applies are "provisioned": locked in the UI — edit the file and re-run instead.
#
# Usage:
#   scripts/grafana-alerts.sh --validate      # check the files only, no network
#   GRAFANA_URL=https://<stack>.grafana.net \
#   SM_API_URL=https://synthetic-monitoring-api-<region>.grafana.net \
#   ALERT_EMAIL=<you@domain> IRM_CONTACT_POINT='<IRM contact point name>' \
#     scripts/grafana-alerts.sh
#
# Prompted (never stored): a Grafana service account token (Administration >
# Service accounts, role Admin: it writes alert rules, contact points, the policy
# tree and a folder) and a Synthetic Monitoring access token (Testing & synthetics
# > Synthetics > Config). SKIP_SYNTHETICS=1 skips the checks.
# Optional: PROJECT (default bryan-dev), AWS_REGION (us-east-1), AWS_ACCOUNT_ID
# (else `aws sts get-caller-identity`), PROM_UID / CW_UID to pick data sources.
#
# The notification policy PUT REPLACES the whole tree. The current tree is saved
# to $TMPDIR/grafana-policy-backup-<time>.json first; restore it by PUTting that
# file to /api/v1/provisioning/policies.
#
# ── One-time setup this script does NOT do ─────────────────────────────────────
#  1. CloudWatch data source (Connections > Data sources > CloudWatch):
#     auth "Grafana Assume Role"; copy the Grafana account ID + external ID into
#       cdk deploy <project>-monitoring -c grafanaAwsAccountId=... -c grafanaExternalId=...
#     then paste the stack's GrafanaRoleArn output into "Assume Role ARN", region
#     us-east-1, Save & test. The same data source serves metrics and Logs Insights.
#  2. Grafana IRM: add an integration of type "Grafana Alerting"; it creates the
#     contact point whose name you pass as IRM_CONTACT_POINT. Create an escalation
#     chain "notify (important) -> wait 5m -> notify (important)" and route the
#     integration to it.
#  3. Phone: install the Grafana IRM app, sign in, verify the device, and in
#     Settings > Important notifications allow it to override Do Not Disturb.
#     Send a test alert from the integration and confirm it rings in DND.
#  4. Synthetic Monitoring: initialise the app once (Testing & synthetics).
#
# Prereqs: jq, curl, aws CLI (for the account ID).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RULES_FILE="${RULES_FILE:-$ROOT/observability/grafana/alert-rules.json}"
POLICY_FILE="${POLICY_FILE:-$ROOT/observability/grafana/notification-policy.json}"
CHECKS_FILE="${CHECKS_FILE:-$ROOT/observability/grafana/synthetic-checks.json}"
PROJECT="${PROJECT:-bryan-dev}"
REGION="${AWS_REGION:-us-east-1}"

die() { echo "error: $*" >&2; exit 1; }
command -v jq >/dev/null || die "jq is required"

# ── 1. Validate the files before touching anything ────────────────────────────
validate() {
  local f
  for f in "$RULES_FILE" "$POLICY_FILE" "$CHECKS_FILE"; do
    jq -e . "$f" >/dev/null 2>&1 || die "$f is not valid JSON"
  done

  local problems
  problems="$(jq -r '
    .rules | to_entries[] | .value as $r | ($r.uid // "rule #\(.key)") as $id |
    ( if (($r.severity // "") | IN("page", "warning")) | not
        then "\($id): severity must be \"page\" or \"warning\" (got \($r.severity // "none"))" else empty end ),
    ( if ($r.uid // "") == "" then "\($id): missing uid" else empty end ),
    ( if ($r.group // "") == "" then "\($id): missing group" else empty end ),
    ( if (($r.op // "") | IN("gt", "lt")) | not then "\($id): op must be gt or lt" else empty end ),
    ( if ($r.threshold | type) != "number" then "\($id): threshold must be a number" else empty end ),
    ( if (($r.noData // "") | IN("OK", "NoData", "Alerting")) | not then "\($id): noData must be OK, NoData or Alerting" else empty end ),
    ( if $r.source == "prometheus" then (if ($r.expr // "") == "" then "\($id): prometheus rule needs expr" else empty end)
      elif $r.source == "cloudwatch" then (if $r.metric.namespace == null or $r.metric.name == null then "\($id): cloudwatch rule needs metric.namespace and metric.name" else empty end)
      elif $r.source == "cloudwatch-logs" then (if ($r.query // "") == "" or ($r.logGroup // "") == "" then "\($id): cloudwatch-logs rule needs query and logGroup" else empty end)
      else "\($id): unknown source \($r.source // "none")" end )
  ' "$RULES_FILE")"
  local dupes
  dupes="$(jq -r '[.rules[].uid] | group_by(.) | map(select(length > 1) | .[0]) | .[]' "$RULES_FILE")"
  [[ -n "$dupes" ]] && problems+=$'\n'"duplicate uid(s): $dupes"
  jq -e '.routes | any(.object_matchers == [["severity", "=", "page"]])' "$POLICY_FILE" >/dev/null \
    || problems+=$'\n'"notification policy has no severity=page route"
  jq -e '(.checks | length) > 0 and all(.checks[]; (.job // "") != "" and ((.target // "") | startswith("https://")))' "$CHECKS_FILE" >/dev/null \
    || problems+=$'\n'"every synthetic check needs a job and an https:// target"

  problems="$(sed '/^$/d' <<<"$problems")"
  if [[ -n "$problems" ]]; then
    echo "Refusing to apply — fix these first:" >&2
    sed 's/^/  - /' <<<"$problems" >&2
    exit 1
  fi
  echo "==> Files valid: $(jq '.rules | length' "$RULES_FILE") rules, $(jq '.checks | length' "$CHECKS_FILE") checks."
}
validate
[[ "${1:-}" == "--validate" ]] && exit 0

# ── 2. Inputs ─────────────────────────────────────────────────────────────────
GRAFANA_URL="${GRAFANA_URL:?Set GRAFANA_URL, e.g. https://<stack>.grafana.net}"
GRAFANA_URL="${GRAFANA_URL%/}"
ALERT_EMAIL="${ALERT_EMAIL:?Set ALERT_EMAIL (warning alerts go there; never committed)}"
IRM_CONTACT_POINT="${IRM_CONTACT_POINT:?Set IRM_CONTACT_POINT to the contact point Grafana IRM created}"
if [[ "${SKIP_SYNTHETICS:-}" != 1 ]]; then
  SM_API_URL="${SM_API_URL:?Set SM_API_URL (Synthetics > Config), or SKIP_SYNTHETICS=1}"
  SM_API_URL="${SM_API_URL%/}"
fi
ACCOUNT="${AWS_ACCOUNT_ID:-$(aws sts get-caller-identity --query Account --output text)}"
[[ "$ACCOUNT" =~ ^[0-9]{12}$ ]] || die "could not determine the AWS account ID (set AWS_ACCOUNT_ID)"

read -rsp "Grafana service account token: " GRAFANA_TOKEN; echo
[[ -n "$GRAFANA_TOKEN" ]] || die "no Grafana token given"
if [[ "${SKIP_SYNTHETICS:-}" != 1 ]]; then
  read -rsp "Synthetic Monitoring access token: " SM_TOKEN; echo
  [[ -n "$SM_TOKEN" ]] || die "no Synthetic Monitoring token given"
fi

# api <method> <url> [body] -> prints body; sets HTTP_STATUS. Fails on 5xx/401/403.
api() {
  local method="$1" url="$2" body="${3:-}" token="$4" out
  local data=()
  [[ -n "$body" ]] && data=(--data-binary "$body")
  out="$(mktemp)"
  HTTP_STATUS="$(curl -sS -o "$out" -w '%{http_code}' -X "$method" \
    -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    "${data[@]}" "$url")"
  cat "$out"; rm -f "$out"
  if [[ "$HTTP_STATUS" =~ ^(401|403|5..)$ ]]; then
    echo >&2; die "$method $url -> HTTP $HTTP_STATUS"
  fi
}
grafana() { api "$1" "$GRAFANA_URL$2" "${3:-}" "$GRAFANA_TOKEN"; }
sm() { api "$1" "$SM_API_URL$2" "${3:-}" "$SM_TOKEN"; }
expect_2xx() { [[ "$HTTP_STATUS" =~ ^2 ]] || die "$1 -> HTTP $HTTP_STATUS: $2"; }

# ── 3. Data sources ───────────────────────────────────────────────────────────
echo "==> Finding data sources..."
DATASOURCES="$(grafana GET /api/datasources)"
pick_ds() { # <type> <name-regex> <override>
  [[ -n "$3" ]] && { echo "$3"; return; }
  local found
  found="$(jq -r --arg t "$1" --arg n "$2" '[.[] | select(.type == $t and (.name | test($n)))] | if length == 1 then .[0].uid else empty end' <<<"$DATASOURCES")"
  [[ -n "$found" ]] || die "expected exactly one $1 data source matching /$2/; set the override (PROM_UID / CW_UID)"
  echo "$found"
}
PROM_UID="$(pick_ds prometheus '-prom$' "${PROM_UID:-}")"
CW_UID="$(pick_ds cloudwatch '.' "${CW_UID:-}")"
echo "    prometheus=$PROM_UID cloudwatch=$CW_UID"

# ── 4. Contact points ─────────────────────────────────────────────────────────
echo "==> Contact points..."
CONTACTS="$(grafana GET /api/v1/provisioning/contact-points)"
jq -e --arg n "$IRM_CONTACT_POINT" 'any(.[]; .name == $n)' <<<"$CONTACTS" >/dev/null \
  || die "no contact point named '$IRM_CONTACT_POINT' (set up the Grafana IRM integration first; see header). Existing: $(jq -r '[.[].name] | unique | join(", ")' <<<"$CONTACTS")"
EMAIL_CP="$(jq -n --arg a "$ALERT_EMAIL" '{uid: "ops-email", name: "ops-email", type: "email", settings: {addresses: $a, singleEmail: true}, disableResolveMessage: false}')"
if jq -e 'any(.[]; .uid == "ops-email")' <<<"$CONTACTS" >/dev/null; then
  grafana PUT /api/v1/provisioning/contact-points/ops-email "$EMAIL_CP" >/dev/null
else
  grafana POST /api/v1/provisioning/contact-points "$EMAIL_CP" >/dev/null
fi
expect_2xx "contact point ops-email" "upsert failed"
echo "    ops-email -> (address from ALERT_EMAIL); page -> $IRM_CONTACT_POINT"

# ── 5. Notification policy (replaces the tree; backup first) ──────────────────
echo "==> Notification policy..."
BACKUP="${TMPDIR:-/tmp}/grafana-policy-backup-$(date +%Y%m%dT%H%M%S).json"
grafana GET /api/v1/provisioning/policies >"$BACKUP"
echo "    previous tree saved to $BACKUP"
POLICY="$(jq --arg irm "$IRM_CONTACT_POINT" 'del(._comment) | walk(if type == "string" then gsub("\\$\\{IRM_CONTACT_POINT\\}"; $irm) else . end)' "$POLICY_FILE")"
grafana PUT /api/v1/provisioning/policies "$POLICY" >/dev/null
expect_2xx "notification policy" "PUT failed"

# ── 6. Folder + rule groups ───────────────────────────────────────────────────
FOLDER_UID="$(jq -r .folder.uid "$RULES_FILE")"
FOLDER_TITLE="$(jq -r .folder.title "$RULES_FILE")"
echo "==> Folder $FOLDER_TITLE..."
grafana GET "/api/folders/$FOLDER_UID" >/dev/null || true
if [[ "$HTTP_STATUS" == 404 ]]; then
  grafana POST /api/folders "$(jq -n --arg u "$FOLDER_UID" --arg t "$FOLDER_TITLE" '{uid: $u, title: $t}')" >/dev/null
  expect_2xx "folder $FOLDER_UID" "create failed"
fi

echo "==> Alert rules..."
EXPANDED="$(jq --arg project "$PROJECT" --arg region "$REGION" --arg account "$ACCOUNT" \
  --arg prom "$PROM_UID" --arg cw "$CW_UID" --arg folder "$FOLDER_UID" '
  def sub_project: walk(if type == "string" then gsub("\\$\\{PROJECT\\}"; $project) else . end);
  def query(r):
    if r.source == "prometheus" then
      {refId: "A", relativeTimeRange: {from: 900, to: 0}, datasourceUid: $prom,
       model: {refId: "A", expr: r.expr, instant: true, range: false, intervalMs: 60000, maxDataPoints: 43200}}
    elif r.source == "cloudwatch" then
      {refId: "A", relativeTimeRange: {from: (r.metric.period * 3), to: 0}, datasourceUid: $cw,
       model: {refId: "A", queryMode: "Metrics", region: "default", namespace: r.metric.namespace,
               metricName: r.metric.name, dimensions: (r.metric.dimensions | map_values([.])),
               statistic: r.metric.statistic, period: (r.metric.period | tostring), matchExact: true,
               metricQueryType: 0, metricEditorMode: 0, id: "", expression: "", label: ""}}
    else
      {refId: "A", relativeTimeRange: {from: 900, to: 0}, datasourceUid: $cw,
       model: {refId: "A", queryMode: "Logs", region: "default", id: "",
               logGroups: [{arn: "arn:aws:logs:\($region):\($account):log-group:\(r.logGroup):*", name: r.logGroup}],
               expression: r.query, statsGroups: (r.statsGroups // [])}}
    end;
  def rule(r):
    {uid: r.uid, title: r.title, folderUID: $folder, ruleGroup: r.group, condition: "C",
     data: [
       query(r),
       {refId: "B", datasourceUid: "__expr__", relativeTimeRange: {from: 0, to: 0},
        model: {refId: "B", type: "reduce", expression: "A", reducer: r.reducer, settings: {mode: "dropNN"}}},
       {refId: "C", datasourceUid: "__expr__", relativeTimeRange: {from: 0, to: 0},
        model: {refId: "C", type: "threshold", expression: "B",
                conditions: [{evaluator: {type: r.op, params: [r.threshold]}}]}}
     ],
     for: r.for, noDataState: r.noData, execErrState: "Error", isPaused: false,
     labels: {severity: r.severity}, annotations: {summary: r.summary}};
  sub_project as $f
  | $f.rules | group_by(.group)
  | map({title: .[0].group, folderUid: $folder, interval: $f.intervalSeconds, rules: map(rule(.))})
' "$RULES_FILE")"
for i in $(seq 0 $(( $(jq length <<<"$EXPANDED") - 1 ))); do
  GROUP="$(jq -c ".[$i]" <<<"$EXPANDED")"
  NAME="$(jq -r .title <<<"$GROUP")"
  grafana PUT "/api/v1/provisioning/folder/$FOLDER_UID/rule-groups/$NAME" "$GROUP" >/dev/null
  expect_2xx "rule group $NAME" "PUT failed"
  echo "    $NAME: $(jq '.rules | length' <<<"$GROUP") rule(s)"
done

# ── 7. Synthetic checks ───────────────────────────────────────────────────────
if [[ "${SKIP_SYNTHETICS:-}" == 1 ]]; then
  echo "==> Synthetic checks skipped (SKIP_SYNTHETICS=1)."
else
  echo "==> Synthetic checks..."
  PROBES="$(sm GET /api/v1/probe/list)"
  PROBE_IDS="$(jq -c --argjson want "$(jq -c .probes "$CHECKS_FILE")" \
    '[.[] | select(.name as $n | $want | index($n)) | .id]' <<<"$PROBES")"
  [[ "$(jq length <<<"$PROBE_IDS")" == "$(jq '.probes | length' "$CHECKS_FILE")" ]] \
    || die "unknown probe name(s) in $CHECKS_FILE; available: $(jq -r '[.[].name] | join(", ")' <<<"$PROBES")"
  EXISTING="$(sm GET /api/v1/check/list)"
  FREQ_MS=$(( $(jq .frequencySeconds "$CHECKS_FILE") * 1000 ))
  TIMEOUT_MS=$(( $(jq .timeoutSeconds "$CHECKS_FILE") * 1000 ))
  for i in $(seq 0 $(( $(jq '.checks | length' "$CHECKS_FILE") - 1 ))); do
    JOB="$(jq -r ".checks[$i].job" "$CHECKS_FILE")"
    TARGET="$(jq -r ".checks[$i].target" "$CHECKS_FILE")"
    BODY="$(jq -n --arg job "$JOB" --arg target "$TARGET" --argjson probes "$PROBE_IDS" \
      --argjson freq "$FREQ_MS" --argjson timeout "$TIMEOUT_MS" '{
        job: $job, target: $target, frequency: $freq, timeout: $timeout, enabled: true,
        basicMetricsOnly: true, alertSensitivity: "none", labels: [], probes: $probes,
        settings: {http: {method: "GET", ipVersion: "V4", noFollowRedirects: false,
                          failIfSSL: false, failIfNotSSL: true, validStatusCodes: [],
                          validHTTPVersions: [], headers: [], failIfBodyMatchesRegexp: [],
                          failIfBodyNotMatchesRegexp: [], failIfHeaderMatchesRegexp: [],
                          failIfHeaderNotMatchesRegexp: []}}}')"
    CURRENT="$(jq -c --arg job "$JOB" '[.[] | select(.job == $job)] | .[0] // empty' <<<"$EXISTING")"
    if [[ -n "$CURRENT" ]]; then
      sm POST /api/v1/check/update "$(jq -c --argjson cur "$CURRENT" '. + {id: $cur.id, tenantId: $cur.tenantId}' <<<"$BODY")" >/dev/null
    else
      sm POST /api/v1/check/add "$BODY" >/dev/null
    fi
    expect_2xx "check $JOB" "upsert failed"
    echo "    $JOB -> $TARGET"
  done
fi

echo "==> Done. In Grafana: Alerting > Alert rules > $FOLDER_TITLE. Send a test page from the IRM integration."
