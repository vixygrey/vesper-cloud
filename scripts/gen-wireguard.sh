#!/usr/bin/env bash
set -euo pipefail
umask 077

# Generates WireGuard server and peer keypairs once into gitignored .secrets/wireguard/
# and renders private-key-bearing client profiles strictly into .secrets/clients/.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_FILE="${REPO_ROOT}/cdk/config.json"
ENDPOINT=""
FORCE=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [--config <path>] [--endpoint <ip-or-host>] [--force]

Options:
  --config <path>      Path to CDK config JSON (default: cdk/config.json)
  --endpoint <host>    WireGuard endpoint host/IP (default: stack ElasticIpAddress or <ELASTIC_IP>)
  --force              Regenerate existing keypairs (WARNING: requires updating all peer devices)
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      CONFIG_FILE="$2"
      shift 2
      ;;
    --endpoint)
      ENDPOINT="$2"
      shift 2
      ;;
    --force)
      FORCE=1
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

for bin in wg jq; do
  if ! command -v "${bin}" >/dev/null 2>&1; then
    echo "ERROR: Required tool '${bin}' is not installed." >&2
    exit 1
  fi
done

if [[ ! -f "${CONFIG_FILE}" ]]; then
  echo "ERROR: Config file not found at ${CONFIG_FILE}." >&2
  echo "Copy cdk/config.example.json to cdk/config.json first." >&2
  exit 1
fi

AWS_REGION="$(jq -r '.awsRegion' "${CONFIG_FILE}")"
WG_DIR="${REPO_ROOT}/.secrets/wireguard"
CLIENTS_DIR="${REPO_ROOT}/.secrets/clients"
mkdir -p "${WG_DIR}" "${CLIENTS_DIR}"
chmod 700 "${REPO_ROOT}/.secrets" "${WG_DIR}" "${CLIENTS_DIR}"

if [[ -z "${ENDPOINT}" ]] && command -v aws >/dev/null 2>&1; then
  ENDPOINT="$(aws cloudformation describe-stacks \
    --region "${AWS_REGION}" \
    --stack-name VesperCloudStack \
    --query "Stacks[0].Outputs[?OutputKey=='ElasticIpAddress'].OutputValue | [0]" \
    --output text 2>/dev/null || true)"
  if [[ "${ENDPOINT}" == "None" ]]; then
    ENDPOINT=""
  fi
fi

if [[ -z "${ENDPOINT}" ]]; then
  ENDPOINT="<ELASTIC_IP>"
  echo "Note: VesperCloudStack is not deployed yet; using placeholder '${ENDPOINT}' in client profiles."
  echo "Re-run with --endpoint <EIP> after 'cdk deploy' to refresh client profiles without rotating keys."
fi

gen_keypair() {
  local base="$1"
  local priv="${WG_DIR}/${base}.key"
  local pub="${WG_DIR}/${base}.pub"

  if [[ -f "${priv}" && -f "${pub}" && "${FORCE}" -eq 0 ]]; then
    echo "Keeping existing keypair: ${base}"
    return 0
  fi

  wg genkey >"${priv}"
  chmod 600 "${priv}"
  wg pubkey <"${priv}" >"${pub}"
  chmod 600 "${pub}"
  echo "Generated keypair: ${base}"
}

write_client_profile() {
  local out_file="$1"
  local peer_label="$2"
  local peer_priv="$3"
  local peer_addr="$4"
  local allowed_ips="$5"
  local keepalive="$6"
  local server_pub="$7"

  {
    echo "# vesperine-${peer_label} WireGuard profile"
    echo "[Interface]"
    echo "PrivateKey = ${peer_priv}"
    echo "Address = ${peer_addr}"
    echo "DNS = 10.8.0.1"
    echo ""
    echo "# vesperine VPN gateway"
    echo "[Peer]"
    echo "PublicKey = ${server_pub}"
    echo "Endpoint = ${ENDPOINT}:51820"
    echo "AllowedIPs = ${allowed_ips}"
    if [[ -n "${keepalive}" ]]; then
      echo "PersistentKeepalive = ${keepalive}"
    fi
  } >"${out_file}"
  chmod 600 "${out_file}"
}

gen_keypair "server"
SERVER_PUB="$(cat "${WG_DIR}/server.pub")"

PEER_COUNT="$(jq -r '.vpnPeers | length' "${CONFIG_FILE}")"
if [[ "${PEER_COUNT}" -eq 0 ]]; then
  echo "ERROR: No vpnPeers configured in ${CONFIG_FILE}." >&2
  exit 1
fi

i=0
while [[ "${i}" -lt "${PEER_COUNT}" ]]; do
  peer_name="$(jq -r ".vpnPeers[${i}].name" "${CONFIG_FILE}")"
  peer_addr="$(jq -r ".vpnPeers[${i}].address" "${CONFIG_FILE}")"

  gen_keypair "peer_${peer_name}"
  peer_priv="$(cat "${WG_DIR}/peer_${peer_name}.key")"

  case "${peer_name}" in
    desktop)
      # ADR-0001: Split-tunnel default profile + on-demand full-tunnel profile for untrusted Wi-Fi
      write_client_profile "${CLIENTS_DIR}/wg-desktop-split.conf" "desktop-split" "${peer_priv}" "${peer_addr}" "10.8.0.0/24" "25" "${SERVER_PUB}"
      write_client_profile "${CLIENTS_DIR}/wg-desktop-full.conf" "desktop-full" "${peer_priv}" "${peer_addr}" "0.0.0.0/0" "25" "${SERVER_PUB}"
      ;;
    phone)
      # Full tunnel by default (configure per-app streaming exclusions in the WireGuard mobile app)
      write_client_profile "${CLIENTS_DIR}/wg-phone.conf" "phone" "${peer_priv}" "${peer_addr}" "0.0.0.0/0" "25" "${SERVER_PUB}"
      ;;
    *)
      write_client_profile "${CLIENTS_DIR}/wg-${peer_name}.conf" "${peer_name}" "${peer_priv}" "${peer_addr}" "10.8.0.0/24" "25" "${SERVER_PUB}"
      ;;
  esac
  i=$((i + 1))
done

echo ""
echo "WireGuard keys stored in: ${WG_DIR} (0600, gitignored)"
echo "Client profiles rendered in: ${CLIENTS_DIR} (0600, gitignored)"
echo "Next step: run ./scripts/seed-secrets.sh to upload keys to SSM Parameter Store."
