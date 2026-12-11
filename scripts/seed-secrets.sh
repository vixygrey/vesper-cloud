#!/usr/bin/env bash
set -euo pipefail
umask 077

# Generates high-entropy secrets and seeds AWS SSM Parameter Store SecureStrings under
# /vesper-cloud/secrets/*. Never prints secrets to stdout/scrollback; writes newly generated
# operator-escrow secrets strictly to 0600 .secrets/escrow-once.txt (or pipes via SECRET_MANAGER_CMD).

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_FILE="${REPO_ROOT}/cdk/config.json"
SSM_PREFIX="/vesper-cloud/secrets"
FORCE=0
DRY_RUN=0
MINT_SES_KEY=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [--config <path>] [--force] [--dry-run] [--mint-ses-key]

Options:
  --config <path>    Path to CDK config JSON (default: cdk/config.json)
  --force            Overwrite existing SSM parameters (use for intentional secret rotation)
  --dry-run          Validate local inputs and print SSM parameter plan without writing to AWS
  --mint-ses-key     Create an IAM access key for vesper-cloud-ses-smtp-relay, derive the
                     region-specific SigV4 SES SMTP password, and upload both to SSM
  -h, --help         Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      CONFIG_FILE="$2"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --mint-ses-key)
      MINT_SES_KEY=1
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

for bin in jq openssl python3 ssh-keygen; do
  if ! command -v "${bin}" >/dev/null 2>&1; then
    echo "ERROR: Required tool '${bin}' is not installed." >&2
    exit 1
  fi
done

if [[ "${DRY_RUN}" -eq 0 ]] && ! command -v aws >/dev/null 2>&1; then
  echo "ERROR: AWS CLI v2 ('aws') is required unless --dry-run is specified." >&2
  exit 1
fi

if [[ ! -f "${CONFIG_FILE}" ]]; then
  echo "ERROR: Config file not found at ${CONFIG_FILE}." >&2
  exit 1
fi

AWS_REGION="$(jq -r '.awsRegion' "${CONFIG_FILE}")"
SES_REGION="$(jq -r '.sesRegion' "${CONFIG_FILE}")"
WG_DIR="${REPO_ROOT}/.secrets/wireguard"
SSH_DIR="${REPO_ROOT}/.secrets/ssh"
ESCROW_FILE="${REPO_ROOT}/.secrets/escrow-once.txt"
mkdir -p "${REPO_ROOT}/.secrets" "${SSH_DIR}"
chmod 700 "${REPO_ROOT}/.secrets" "${SSH_DIR}"

ESCROW_WRITTEN=0

record_escrow() {
  local label="$1"
  local secret_value="$2"
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    return 0
  fi
  if [[ -n "${SECRET_MANAGER_CMD:-}" ]]; then
    printf '%s=%s\n' "${label}" "${secret_value}" | eval "${SECRET_MANAGER_CMD}" >/dev/null
    return 0
  fi
  if [[ "${ESCROW_WRITTEN}" -eq 0 ]]; then
    {
      echo "# vesper-cloud bootstrap escrow secrets (generated $(date -u +%Y-%m-%dT%H:%M:%SZ))"
      echo "# Copy into your Git-synced secret manager AND offline escrow, then securely delete this file."
    } >"${ESCROW_FILE}"
    chmod 600 "${ESCROW_FILE}"
  fi
  printf '%s=%s\n' "${label}" "${secret_value}" >>"${ESCROW_FILE}"
  ESCROW_WRITTEN=1
}

rand_b64() {
  local bytes="$1"
  openssl rand -base64 "${bytes}" | tr -d '\n'
}

rand_hex() {
  local bytes="$1"
  openssl rand -hex "${bytes}"
}

rand_ntfy_token() {
  # ntfy access token format: tk_ followed by 29 lowercase alphanumeric characters
  python3 -c 'import secrets, string; a = string.ascii_lowercase + string.digits; print("tk_" + "".join(secrets.choice(a) for _ in range(29)))'
}

bcrypt_hash() {
  local plaintext="$1"
  if command -v htpasswd >/dev/null 2>&1; then
    htpasswd -nbBC 10 "" "${plaintext}" | tr -d ':\n'
    return 0
  fi
  if python3 -c "import bcrypt" >/dev/null 2>&1; then
    python3 -c 'import bcrypt, sys; pw = sys.stdin.read().encode(); print(bcrypt.hashpw(pw, bcrypt.gensalt(rounds=10)).decode())' <<<"${plaintext}"
    return 0
  fi
  if command -v podman >/dev/null 2>&1; then
    printf '%s\n%s\n' "${plaintext}" "${plaintext}" |
      podman run --rm -i docker.io/binwiederhier/ntfy:v2.38.4 user hash 2>/dev/null |
      grep -Eo '[$]2[aby][$][0-9]{2}[$][./A-Za-z0-9]{53}' | head -n1
    return 0
  fi
  echo "ERROR: Need 'htpasswd', Python 'bcrypt', or 'podman' to compute bcrypt password hashes." >&2
  exit 1
}

derive_ses_smtp_password() {
  local region="$1"
  local secret_access_key="$2"
  python3 -c '
import base64, hashlib, hmac, sys
region = sys.argv[1]
secret = sys.stdin.read().strip()
def sign(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()
sig = sign(("AWS4" + secret).encode("utf-8"), "11111111")
sig = sign(sig, region)
sig = sign(sig, "ses")
sig = sign(sig, "aws4_request")
sig = sign(sig, "SendRawEmail")
print(base64.b64encode(b"\x04" + sig).decode("ascii"))
' "${region}" <<<"${secret_access_key}"
}

ssm_exists() {
  local name="$1"
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    return 1
  fi
  aws ssm get-parameter --region "${AWS_REGION}" --name "${name}" >/dev/null 2>&1
}

put_secret() {
  local name="$1"
  local value="$2"
  local desc="$3"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] would seed SecureString ${name} (${desc})"
    return 0
  fi

  if [[ "${FORCE}" -eq 0 ]] && ssm_exists "${name}"; then
    echo "Keeping existing SSM parameter: ${name}"
    return 0
  fi

  aws ssm put-parameter \
    --region "${AWS_REGION}" \
    --name "${name}" \
    --type "SecureString" \
    --value "${value}" \
    --description "${desc}" \
    --overwrite >/dev/null
  echo "Seeded SSM parameter: ${name}"
}

seed_random_secret() {
  local name="$1"
  local generator="$2"
  local desc="$3"
  local escrow_key="${4:-}"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] would generate and seed SecureString ${name} (${desc})"
    return 0
  fi

  if [[ "${FORCE}" -eq 0 ]] && ssm_exists "${name}"; then
    echo "Keeping existing SSM parameter: ${name}"
    return 0
  fi

  local val
  val="$(eval "${generator}")"
  put_secret "${name}" "${val}" "${desc}"
  if [[ -n "${escrow_key}" ]]; then
    record_escrow "${escrow_key}" "${val}"
  fi
}

seed_bcrypt_secret() {
  local name="$1"
  local desc="$2"
  local escrow_key="$3"

  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] would generate bcrypt hash and seed SecureString ${name} (${desc})"
    return 0
  fi

  if [[ "${FORCE}" -eq 0 ]] && ssm_exists "${name}"; then
    echo "Keeping existing SSM parameter: ${name}"
    return 0
  fi

  local plain hash
  plain="$(rand_b64 24)"
  hash="$(bcrypt_hash "${plain}")"
  put_secret "${name}" "${hash}" "${desc}"
  record_escrow "${escrow_key}" "${plain}"
}

# 1. WireGuard keys (must be generated first via ./scripts/gen-wireguard.sh)
if [[ -f "${WG_DIR}/server.key" && -f "${WG_DIR}/server.pub" ]]; then
  put_secret "${SSM_PREFIX}/wireguard/server_private_key" "$(cat "${WG_DIR}/server.key")" "WireGuard server private key"
  put_secret "${SSM_PREFIX}/wireguard/server_public_key" "$(cat "${WG_DIR}/server.pub")" "WireGuard server public key"

  PEER_COUNT="$(jq -r '.vpnPeers | length' "${CONFIG_FILE}")"
  i=0
  while [[ "${i}" -lt "${PEER_COUNT}" ]]; do
    peer_name="$(jq -r ".vpnPeers[${i}].name" "${CONFIG_FILE}")"
    peer_ssm="$(jq -r ".vpnPeers[${i}].publicKeySsmPath" "${CONFIG_FILE}")"
    peer_pub_file="${WG_DIR}/peer_${peer_name}.pub"
    if [[ ! -f "${peer_pub_file}" ]]; then
      echo "ERROR: Missing ${peer_pub_file}. Run ./scripts/gen-wireguard.sh first." >&2
      exit 1
    fi
    put_secret "${peer_ssm}" "$(cat "${peer_pub_file}")" "WireGuard peer ${peer_name} public key"
    i=$((i + 1))
  done
elif [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[dry-run] WireGuard keys not generated yet; run ./scripts/gen-wireguard.sh before live seeding."
else
  echo "ERROR: Missing WireGuard keys in ${WG_DIR}. Run ./scripts/gen-wireguard.sh first." >&2
  exit 1
fi

# 2. Persistent SSH host key (prevents host key mismatch warnings after bare-metal restore)
SSH_HOST_KEY="${SSH_DIR}/ssh_host_ed25519_key"
if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[dry-run] would seed SecureString ${SSM_PREFIX}/ssh/host_ed25519_key (Persisted host SSH Ed25519 key)"
else
  if [[ ! -f "${SSH_HOST_KEY}" ]]; then
    ssh-keygen -t ed25519 -N "" -C "vesperine-host" -f "${SSH_HOST_KEY}" >/dev/null
    chmod 600 "${SSH_HOST_KEY}"
  fi
  put_secret "${SSM_PREFIX}/ssh/host_ed25519_key" "$(cat "${SSH_HOST_KEY}")" "Persisted host SSH Ed25519 private key"
fi

# 2b. Optional admin SSH public key & soft-serve initial admin key (seeded from ADMIN_SSH_PUBKEY_FILE if present)
ADMIN_PUBKEY_FILE="${ADMIN_SSH_PUBKEY_FILE:-${HOME}/.ssh/id_ed25519.pub}"
if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[dry-run] would seed SecureString ${SSM_PREFIX}/ssh/admin_authorized_keys and ${SSM_PREFIX}/soft-serve/admin_ssh_pubkey (from ${ADMIN_PUBKEY_FILE})"
elif [[ -r "${ADMIN_PUBKEY_FILE}" ]]; then
  admin_pub="$(cat "${ADMIN_PUBKEY_FILE}")"
  put_secret "${SSM_PREFIX}/ssh/admin_authorized_keys" "${admin_pub}" "Admin SSH authorized key for vesperine"
  put_secret "${SSM_PREFIX}/soft-serve/admin_ssh_pubkey" "${admin_pub}" "Initial admin SSH key for soft-serve"
  unset admin_pub
else
  echo "Note: ${ADMIN_PUBKEY_FILE} not found; set ADMIN_SSH_PUBKEY_FILE=/path/to/key.pub to seed admin SSH & soft-serve keys."
fi

# 3. Consolidated ADR-0021 secrets: rustic/restic, ntfy (incl. revocable desktop token), Stalwart 1.x, Miniflux, Atuin, Ente
seed_random_secret "${SSM_PREFIX}/restic/password" "rand_b64 32" "rustic/restic backup repository password" "RESTIC_REPOSITORY_PASSWORD"

seed_bcrypt_secret "${SSM_PREFIX}/ntfy/admin_password_hash" "ntfy admin bcrypt password hash" "NTFY_ADMIN_PASSWORD"
seed_bcrypt_secret "${SSM_PREFIX}/ntfy/server_password_hash" "ntfy server alert user bcrypt password hash" "NTFY_SERVER_USER_PASSWORD"
seed_random_secret "${SSM_PREFIX}/ntfy/server_token" "rand_ntfy_token" "ntfy host alert bearer token"
seed_random_secret "${SSM_PREFIX}/ntfy/desktop_token" "rand_ntfy_token" "ntfy revocable write-only desktop token (agents + alerts)" "NTFY_DESKTOP_TOKEN"

seed_random_secret "${SSM_PREFIX}/stalwart/admin_password" "rand_b64 24" "Stalwart 1.x admin password" "STALWART_ADMIN_PASSWORD"
seed_random_secret "${SSM_PREFIX}/stalwart/api_key" "rand_hex 32" "Stalwart 1.x management API key"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[dry-run] would seed SecureString ${SSM_PREFIX}/miniflux/admin_credentials (Miniflux ADMIN_USERNAME/ADMIN_PASSWORD file)"
elif [[ "${FORCE}" -eq 1 ]] || ! ssm_exists "${SSM_PREFIX}/miniflux/admin_credentials"; then
  mf_pw="$(rand_b64 24)"
  mf_creds="$(printf 'ADMIN_USERNAME=admin\nADMIN_PASSWORD=%s\n' "${mf_pw}")"
  record_escrow "MINIFLUX_ADMIN_PASSWORD" "${mf_pw}"
  put_secret "${SSM_PREFIX}/miniflux/admin_credentials" "${mf_creds}" "Miniflux admin credentials EnvironmentFile"
  unset mf_pw mf_creds
else
  echo "[skip] ${SSM_PREFIX}/miniflux/admin_credentials already exists (pass --force to rotate)"
fi

seed_random_secret "${SSM_PREFIX}/atuin/db_password" "rand_hex 24" "Atuin PostgreSQL password"

seed_random_secret "${SSM_PREFIX}/ente/db_password" "rand_hex 24" "Ente Postgres password"
seed_random_secret "${SSM_PREFIX}/ente/key_encryption" "rand_b64 32" "Ente 32-byte encryption key"
seed_random_secret "${SSM_PREFIX}/ente/key_hash" "rand_b64 64" "Ente 64-byte hash key"
seed_random_secret "${SSM_PREFIX}/ente/jwt_secret" "rand_b64 32" "Ente 32-byte JWT secret"
seed_random_secret "${SSM_PREFIX}/ente/smtp_password" "rand_b64 24" "Ente internal SMTP password"

if [[ "${MINT_SES_KEY}" -eq 1 ]]; then
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] would mint IAM access key for vesper-cloud-ses-smtp-relay and derive SigV4 SES SMTP password for ${SES_REGION}"
  else
    key_json="$(aws iam create-access-key --user-name vesper-cloud-ses-smtp-relay --output json)"
    ses_ak="$(jq -r '.AccessKey.AccessKeyId' <<<"${key_json}")"
    ses_sk="$(jq -r '.AccessKey.SecretAccessKey' <<<"${key_json}")"
    ses_smtp_pw="$(derive_ses_smtp_password "${SES_REGION}" "${ses_sk}")"
    unset key_json ses_sk
    FORCE=1 put_secret "${SSM_PREFIX}/stalwart/ses_smtp_user" "${ses_ak}" "SES SMTP username (IAM access key ID)"
    FORCE=1 put_secret "${SSM_PREFIX}/stalwart/ses_smtp_password" "${ses_smtp_pw}" "Derived SigV4 SES SMTP password (${SES_REGION})"
    unset ses_ak ses_smtp_pw
    echo "Minted SES SMTP credentials for region ${SES_REGION} and stored in SSM."
  fi
else
  echo "Note: Run with --mint-ses-key after 'cdk deploy' creates vesper-cloud-ses-smtp-relay to derive and upload SES SMTP credentials."
fi

if [[ "${ESCROW_WRITTEN}" -eq 1 ]]; then
  echo ""
  echo "IMPORTANT: Newly generated operator secrets were written ONLY to: ${ESCROW_FILE} (mode 0600)."
  echo "Nothing was printed to stdout. Save them to your Git-synced secret manager + offline escrow, then delete ${ESCROW_FILE}."
fi
