#!/usr/bin/env bash
set -euo pipefail

# Deploys CDK stack changes and triggers host bootstrap.sh via AWS SSM Run Command
# without replacing the EC2 instance (UserData stays constant; host uses vixygrey-agent
# with zero AWS CLI installed on the EC2 instance).
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_FILE="config.json"
DEPLOY_ALL=0
SKIP_CDK=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [--config <file>] [--all] [--skip-cdk]

Options:
  --config <file>   Config file path relative to cdk/ or absolute (default: config.json)
  --all             Deploy both VixygreyServerReplicaStack and VixygreyServerStack
  --skip-cdk        Skip 'cdk deploy' and only run SSM Run Command bootstrap.sh on the host
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      CONFIG_FILE="$2"
      shift 2
      ;;
    --all)
      DEPLOY_ALL=1
      shift
      ;;
    --skip-cdk)
      SKIP_CDK=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

for bin in aws jq; do
  if ! command -v "${bin}" >/dev/null 2>&1; then
    echo "ERROR: Required tool '${bin}' is not installed." >&2
    exit 1
  fi
done

if [[ "${CONFIG_FILE}" = /* ]]; then
  CONFIG_PATH="${CONFIG_FILE}"
else
  CONFIG_PATH="${REPO_ROOT}/cdk/${CONFIG_FILE}"
fi

if [[ ! -f "${CONFIG_PATH}" ]]; then
  echo "ERROR: Config file not found at ${CONFIG_PATH}." >&2
  exit 1
fi

AWS_REGION="$(jq -r '.awsRegion' "${CONFIG_PATH}")"

if [[ "${SKIP_CDK}" -eq 0 ]]; then
  echo "==> Deploying CDK infrastructure (${CONFIG_FILE})..."
  (
    cd "${REPO_ROOT}/cdk"
    if [[ "${DEPLOY_ALL}" -eq 1 ]]; then
      npx cdk deploy --all -c "configFile=${CONFIG_FILE}" --require-approval broadening
    else
      npx cdk deploy VixygreyServerStack -c "configFile=${CONFIG_FILE}" --require-approval broadening
    fi
  )
fi

INSTANCE_ID="$(aws cloudformation describe-stacks \
  --region "${AWS_REGION}" \
  --stack-name VixygreyServerStack \
  --query "Stacks[0].Outputs[?OutputKey=='InstanceId'].OutputValue | [0]" \
  --output text)"

if [[ -z "${INSTANCE_ID}" || "${INSTANCE_ID}" == "None" ]]; then
  echo "ERROR: Could not resolve InstanceId output from VixygreyServerStack in ${AWS_REGION}." >&2
  exit 1
fi

echo "==> Triggering non-replacing host config deploy on ${INSTANCE_ID} via SSM Run Command..."

# shellcheck disable=SC2016
REMOTE_COMMANDS="$(jq -nc '[
  "set -euo pipefail",
  "IMDS_TOKEN=\"$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H '\''X-aws-ec2-metadata-token-ttl-seconds: 21600'\'')\"",
  "AGENT_URL=\"$(curl -fsS -H \"X-aws-ec2-metadata-token: ${IMDS_TOKEN}\" http://169.254.169.254/latest/meta-data/tags/instance/VixygreyAgentUrl)\"",
  "AGENT_SHA=\"$(curl -fsS -H \"X-aws-ec2-metadata-token: ${IMDS_TOKEN}\" http://169.254.169.254/latest/meta-data/tags/instance/VixygreyAgentSha256)\"",
  "case \"${AGENT_URL}\" in https://*) ;; *) echo \"ERROR: VixygreyAgentUrl must use https://\" >&2; exit 1 ;; esac",
  "AGENT_BIN=/usr/local/bin/vixygrey-agent",
  "if [[ ! -x \"${AGENT_BIN}\" ]] || [[ \"$(sha256sum \"${AGENT_BIN}\" | awk '\''{print $1}'\'')\" != \"${AGENT_SHA}\" ]]; then TMP_BIN=\"$(mktemp /tmp/vixygrey-agent.XXXXXX)\"; curl -fsSL --proto '\''=https'\'' --tlsv1.2 \"${AGENT_URL}\" -o \"${TMP_BIN}\"; ACTUAL_SHA=\"$(sha256sum \"${TMP_BIN}\" | awk '\''{print $1}'\'')\"; if [[ \"${ACTUAL_SHA}\" != \"${AGENT_SHA}\" ]]; then rm -f \"${TMP_BIN}\"; echo \"ERROR: vixygrey-agent SHA-256 mismatch\" >&2; exit 1; fi; install -m 0755 -o root -g root \"${TMP_BIN}\" \"${AGENT_BIN}\"; rm -f \"${TMP_BIN}\"; fi",
  "\"${AGENT_BIN}\" bundle fetch",
  "chmod +x /opt/vixygrey-server/host/bootstrap.sh",
  "/opt/vixygrey-server/host/bootstrap.sh"
]')"

COMMAND_ID="$(aws ssm send-command \
  --region "${AWS_REGION}" \
  --instance-ids "${INSTANCE_ID}" \
  --document-name "AWS-RunShellScript" \
  --comment "vixygrey-server config bundle deploy" \
  --parameters "{\"commands\":${REMOTE_COMMANDS}}" \
  --query "Command.CommandId" \
  --output text)"

echo "==> Waiting for SSM command ${COMMAND_ID}..."
aws ssm wait command-executed \
  --region "${AWS_REGION}" \
  --command-id "${COMMAND_ID}" \
  --instance-id "${INSTANCE_ID}" || true

INVOCATION_JSON="$(aws ssm get-command-invocation \
  --region "${AWS_REGION}" \
  --command-id "${COMMAND_ID}" \
  --instance-id "${INSTANCE_ID}" \
  --output json)"

STATUS="$(jq -r '.Status' <<<"${INVOCATION_JSON}")"
STDOUT="$(jq -r '.StandardOutputContent' <<<"${INVOCATION_JSON}")"
STDERR="$(jq -r '.StandardErrorContent' <<<"${INVOCATION_JSON}")"

echo "==> SSM command status: ${STATUS}"
if [[ -n "${STDOUT}" ]]; then
  echo "--- stdout ---"
  printf '%s\n' "${STDOUT}"
fi
if [[ -n "${STDERR}" ]]; then
  echo "--- stderr ---" >&2
  printf '%s\n' "${STDERR}" >&2
fi

if [[ "${STATUS}" != "Success" ]]; then
  echo "ERROR: Host bootstrap command failed with status '${STATUS}'." >&2
  exit 1
fi

echo "==> Host deployment converged cleanly."
