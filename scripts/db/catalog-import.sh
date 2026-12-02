#!/usr/bin/env bash
#
# Import marketing-app's agent catalog into the private RDS instance via the
# one-off catalog-import task in the bryan-dev-dbadmin stack (agent-catalog
# design D14). Mandatory and idempotent: run it every deploy, AFTER
# scripts/db/migrate-marketing.sh and BEFORE deploying -marketing / -console.
#
# Usage:
#   scripts/db/catalog-import.sh -dry-run       # check + report, writes nothing
#   scripts/db/catalog-import.sh                # the real import
#   scripts/db/catalog-import.sh -reach-now info            # list re-pins only
#   scripts/db/catalog-import.sh -reach-now info -confirm   # commit re-pins
#
# Arguments are appended to the image's entrypoint
# (/catalog-import -dir /catalog -agents /catalog/agents).
# The image (and so the catalog) is the whatsappAgent tag in image-tags.json,
# baked into the task def — bump the tag and `cdk deploy bryan-dev-dbadmin` first.
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
STACK="${DBADMIN_STACK:-bryan-dev-dbadmin}"

OUTPUTS_JSON="$(aws cloudformation describe-stacks \
  --stack-name "$STACK" --region "$REGION" \
  --query 'Stacks[0].Outputs' --output json)"

get_output() {
  python3 -c "import sys,json; o=json.load(sys.stdin); print(next(x['OutputValue'] for x in o if x['OutputKey']=='$1'))"
}

CLUSTER="$(printf '%s' "$OUTPUTS_JSON" | get_output ClusterName)"
TASKDEF="$(printf '%s' "$OUTPUTS_JSON" | get_output MarketingCatalogImportTaskDefArn)"
SG="$(printf '%s' "$OUTPUTS_JSON" | get_output AdminSecurityGroupId)"
SUBNETS="$(printf '%s' "$OUTPUTS_JSON" | get_output PublicSubnetIds)"
LOG_GROUP="$(printf '%s' "$OUTPUTS_JSON" | get_output LogGroupName)"

OVERRIDES_FILE="$(mktemp)"
trap 'rm -f "$OVERRIDES_FILE"' EXIT
python3 -c '
import json, sys
o = {"name": "catalog-import"}
if sys.argv[1:]:  # no args: keep the bare entrypoint (an empty override is not "none")
    o["command"] = sys.argv[1:]
print(json.dumps({"containerOverrides": [o]}))
' "$@" > "$OVERRIDES_FILE"

echo "==> catalog-import $* (task def ${TASKDEF##*/})"
TASK_ARN="$(aws ecs run-task \
  --cluster "$CLUSTER" \
  --task-definition "$TASKDEF" \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS],securityGroups=[$SG],assignPublicIp=ENABLED}" \
  --overrides "file://$OVERRIDES_FILE" \
  --region "$REGION" \
  --query 'tasks[0].taskArn' --output text)"

if [[ -z "$TASK_ARN" || "$TASK_ARN" == "None" ]]; then
  echo "Failed to start task." >&2
  exit 1
fi
TASK_ID="${TASK_ARN##*/}"
echo "    task: $TASK_ID"

aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$TASK_ARN" --region "$REGION"

echo "==> Task output:"
aws logs get-log-events \
  --log-group-name "$LOG_GROUP" \
  --log-stream-name "catalog-import/catalog-import/$TASK_ID" \
  --region "$REGION" \
  --query 'events[*].message' --output text 2>/dev/null || echo "(no logs captured)"

EXIT_CODE="$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK_ARN" --region "$REGION" \
  --query 'tasks[0].containers[0].exitCode' --output text)"
echo "==> Exit code: $EXIT_CODE"
[[ "$EXIT_CODE" == "0" ]] || { echo "catalog-import FAILED — see output above." >&2; exit 1; }
