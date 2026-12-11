#!/usr/bin/env bash
set -Eeuo pipefail

# Idempotent 10-stage host bootstrap for vixygrey-server on Ubuntu 24.04 ARM64 (SDS §3.1).
# Safe to run at initial boot (via constant EC2 UserData) and on subsequent config deploys
# via AWS SSM Run Command (scripts/deploy-host.sh) without dropping active WireGuard peers.

export DEBIAN_FRONTEND=noninteractive

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_NAME="vixygrey-server"
SSM_PREFIX="/${APP_NAME}"
ETC_DIR="/etc/${APP_NAME}"
CFG_DIR="${ETC_DIR}/config"
SECRETS_DIR="${ETC_DIR}/secrets"
HOST_ENV="${ETC_DIR}/host.env"
QUADLET_DIR="/etc/containers/systemd"

SSM_TMP=""
cleanup() {
  if [[ -n "${SSM_TMP}" && -f "${SSM_TMP}" ]]; then
    rm -f "${SSM_TMP}"
  fi
}
trap cleanup EXIT

log() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

if [[ "$(id -u)" -ne 0 ]]; then
  echo "ERROR: bootstrap.sh must run as root." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Stage 0: Resolve IMDSv2 metadata, uplink interface, and SSM host-env
# ---------------------------------------------------------------------------
log "Stage 0: Resolving instance metadata and SSM host-env"
mkdir -p "${ETC_DIR}" "${CFG_DIR}" "${SECRETS_DIR}"
chmod 755 "${ETC_DIR}" "${CFG_DIR}"
chmod 700 "${SECRETS_DIR}"

IMDS_TOKEN="$(curl -fsS -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")"
AWS_REGION="$(curl -fsS -H "X-aws-ec2-metadata-token: ${IMDS_TOKEN}" http://169.254.169.254/latest/meta-data/placement/region)"
PRIVATE_IP="$(curl -fsS -H "X-aws-ec2-metadata-token: ${IMDS_TOKEN}" http://169.254.169.254/latest/meta-data/local-ipv4)"
UPLINK_IFACE="$(ip -o -4 route show to default | awk '{print $5; exit}')"

if [[ -z "${UPLINK_IFACE}" || -z "${PRIVATE_IP}" ]]; then
  echo "ERROR: Could not determine UPLINK_IFACE (${UPLINK_IFACE}) or PRIVATE_IP (${PRIVATE_IP})." >&2
  exit 1
fi

{
  aws ssm get-parameter \
    --region "${AWS_REGION}" \
    --name "${SSM_PREFIX}/config/host-env" \
    --query "Parameter.Value" \
    --output text
  printf 'PRIVATE_IP=%s\n' "${PRIVATE_IP}"
  printf 'UPLINK_IFACE=%s\n' "${UPLINK_IFACE}"
} >"${HOST_ENV}"
chmod 644 "${HOST_ENV}"

set -a
# shellcheck source=/dev/null
source "${HOST_ENV}"
set +a

# ---------------------------------------------------------------------------
# Stage 1: Packages, Chrony Amazon Time Sync (169.254.169.123), Podman timers
# ---------------------------------------------------------------------------
log "Stage 1: Installing host packages and configuring Chrony time sync"
apt-get update -qq
apt-get install -y -qq \
  podman uidmap slirp4netns aardvark-dns netavark \
  wireguard-tools nftables restic sqlite3 zstd jq gettext-base \
  chrony unattended-upgrades apt-listchanges

mkdir -p /etc/chrony/sources.d
cat >/etc/chrony/sources.d/amazon-time-sync.sources <<'EOF'
server 169.254.169.123 prefer iburst minpoll 4 maxpoll 4
EOF
systemctl enable --now chrony.service
systemctl restart chrony.service

# ADR-0017: All container updates flow through Renovate PRs with SHA256 digest pinning.
systemctl disable --now podman-auto-update.timer 2>/dev/null || true

# ---------------------------------------------------------------------------
# Stage 2: Deterministic /srv EBS volume mount and 2 GiB swapfile
# ---------------------------------------------------------------------------
log "Stage 2: Mounting /srv data volume and ensuring 2 GiB swapfile"
mkdir -p /srv

if [[ -n "${SRV_VOLUME_ID:-}" ]]; then
  VOL_LINK="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${SRV_VOLUME_ID//-/}"
  for _ in $(seq 1 30); do
    [[ -b "${VOL_LINK}" ]] && break
    sleep 1
  done
  if [[ ! -b "${VOL_LINK}" ]]; then
    echo "ERROR: Expected /srv volume device ${VOL_LINK} not found." >&2
    exit 1
  fi
  # Format ONLY if no existing filesystem signature is detected (ADR-0008).
  if ! blkid "${VOL_LINK}" >/dev/null 2>&1; then
    log "Formatting empty /srv data volume ${VOL_LINK} as ext4"
    mkfs.ext4 -L vixygrey-srv "${VOL_LINK}"
  fi
  if ! grep -q '^LABEL=vixygrey-srv[[:space:]]\+/srv[[:space:]]' /etc/fstab; then
    echo "LABEL=vixygrey-srv /srv ext4 defaults,noatime,nofail 0 2" >>/etc/fstab
  fi
  if ! mountpoint -q /srv; then
    mount /srv
  fi
fi

if [[ ! -f /swapfile ]]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
fi
if ! grep -q '^/swapfile[[:space:]]' /etc/fstab; then
  echo "/swapfile none swap sw 0 0" >>/etc/fstab
fi
if ! grep -q '/swapfile' < <(swapon --show); then
  swapon /swapfile
fi

# ---------------------------------------------------------------------------
# Stage 3: Separate stateful /srv directories from rebuildable /etc configs
# ---------------------------------------------------------------------------
log "Stage 3: Creating stateful /srv and config directory trees"
mkdir -p \
  /srv/caddy/data /srv/caddy/config \
  /srv/forgejo \
  /srv/ntfy \
  /srv/stalwart/etc /srv/stalwart/data \
  /srv/sftpgo \
  /srv/ente/postgres \
  /srv/freshrss \
  /srv/linkding \
  /srv/syncthing \
  /srv/_dumps/stalwart

mkdir -p \
  "${CFG_DIR}/caddy" \
  "${CFG_DIR}/blocky" \
  "${CFG_DIR}/forgejo" \
  "${CFG_DIR}/ntfy" \
  "${CFG_DIR}/stalwart" \
  "${CFG_DIR}/sftpgo" \
  "${CFG_DIR}/syncthing" \
  "${CFG_DIR}/restic"

chown -R 1000:1000 /srv/forgejo /srv/sftpgo /srv/syncthing
chown -R 2000:2000 /srv/stalwart /srv/_dumps/stalwart
chown -R 70:70 /srv/ente/postgres

# ---------------------------------------------------------------------------
# Stage 4: Sysctl, journald privacy cap (14d / 256M), unattended-upgrades
# ---------------------------------------------------------------------------
log "Stage 4: Applying sysctl, journald retention cap, and unattended-upgrades"
install -m 0644 "${SCRIPT_DIR}/sysctl/99-vixygrey-server.conf" /etc/sysctl.d/99-vixygrey-server.conf
sysctl --system >/dev/null

mkdir -p /etc/systemd/journald.conf.d
cat >/etc/systemd/journald.conf.d/10-vixygrey-server.conf <<'EOF'
[Journal]
SystemMaxUse=256M
MaxRetentionSec=14d
EOF
systemctl restart systemd-journald

cat >/etc/apt/apt.conf.d/51-vixygrey-server-unattended <<'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "05:30";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
EOF

# ---------------------------------------------------------------------------
# Stage 5: Fetch /vixygrey-server/* secrets from SSM and render configs
# ---------------------------------------------------------------------------
log "Stage 5: Fetching SSM SecureStrings and rendering secret/config files"
SSM_TMP="$(mktemp /tmp/vixygrey-ssm.XXXXXX)"
chmod 600 "${SSM_TMP}"
aws ssm get-parameters-by-path \
  --region "${AWS_REGION}" \
  --path "${SSM_PREFIX}" \
  --recursive \
  --with-decryption \
  --output json >"${SSM_TMP}"

ssm_val() {
  local path="$1"
  jq -r --arg p "${path}" '.Parameters[] | select(.Name == $p) | .Value' "${SSM_TMP}" | head -n1
}

write_secret_file() {
  local target="$1"
  local content="$2"
  install -m 0600 -o root -g root /dev/null "${target}"
  printf '%s' "${content}" >"${target}"
}

WG_SERVER_PRIVATE_KEY="$(ssm_val "${SSM_PREFIX}/wireguard/server_private_key")"
WG_PEER_PHONE_PUBKEY="$(ssm_val "${SSM_PREFIX}/wireguard/peer_phone_pubkey")"
WG_PEER_DESKTOP_PUBKEY="$(ssm_val "${SSM_PREFIX}/wireguard/peer_desktop_pubkey")"
WG_PEER_SPARE_PUBKEY="$(ssm_val "${SSM_PREFIX}/wireguard/peer_spare_pubkey")"
export WG_SERVER_PRIVATE_KEY WG_PEER_PHONE_PUBKEY WG_PEER_DESKTOP_PUBKEY WG_PEER_SPARE_PUBKEY

RESTIC_PASSWORD="$(ssm_val "${SSM_PREFIX}/restic/password")"
if [[ -n "${RESTIC_PASSWORD}" ]]; then
  write_secret_file "${SECRETS_DIR}/restic.password" "${RESTIC_PASSWORD}"
fi

FORGEJO_SECRET_KEY="$(ssm_val "${SSM_PREFIX}/forgejo/secret_key")"
FORGEJO_INTERNAL_TOKEN="$(ssm_val "${SSM_PREFIX}/forgejo/internal_token")"
FORGEJO_SMTP_PASSWORD="$(ssm_val "${SSM_PREFIX}/forgejo/smtp_password")"
if [[ -n "${FORGEJO_SECRET_KEY}" ]]; then
  write_secret_file "${SECRETS_DIR}/forgejo.env" "$(
    cat <<EOF
FORGEJO__security__SECRET_KEY=${FORGEJO_SECRET_KEY}
FORGEJO__security__INTERNAL_TOKEN=${FORGEJO_INTERNAL_TOKEN}
FORGEJO__mailer__PASSWD=${FORGEJO_SMTP_PASSWORD}
EOF
  )"
fi

NTFY_ADMIN_PASSWORD_HASH="$(ssm_val "${SSM_PREFIX}/ntfy/admin_password_hash")"
NTFY_SERVER_PASSWORD_HASH="$(ssm_val "${SSM_PREFIX}/ntfy/server_password_hash")"
NTFY_SERVER_TOKEN="$(ssm_val "${SSM_PREFIX}/ntfy/server_token")"
export NTFY_ADMIN_PASSWORD_HASH NTFY_SERVER_PASSWORD_HASH NTFY_SERVER_TOKEN
if [[ -n "${NTFY_SERVER_TOKEN}" ]]; then
  write_secret_file "${SECRETS_DIR}/ntfy-alert.env" "$(printf 'NTFY_TOKEN=%s\n' "${NTFY_SERVER_TOKEN}")"
fi

STALWART_ADMIN_PASSWORD="$(ssm_val "${SSM_PREFIX}/stalwart/admin_password")"
STALWART_API_KEY="$(ssm_val "${SSM_PREFIX}/stalwart/api_key")"
SES_SMTP_USER="$(ssm_val "${SSM_PREFIX}/stalwart/ses_smtp_user")"
SES_SMTP_PASSWORD="$(ssm_val "${SSM_PREFIX}/stalwart/ses_smtp_password")"
STALWART_S3_ACCESS_KEY="$(ssm_val "${SSM_PREFIX}/stalwart/s3_access_key")"
STALWART_S3_SECRET_KEY="$(ssm_val "${SSM_PREFIX}/stalwart/s3_secret_key")"
STALWART_ACME_ACCESS_KEY="$(ssm_val "${SSM_PREFIX}/stalwart/acme_access_key")"
STALWART_ACME_SECRET_KEY="$(ssm_val "${SSM_PREFIX}/stalwart/acme_secret_key")"
export STALWART_ADMIN_PASSWORD STALWART_API_KEY SES_SMTP_USER SES_SMTP_PASSWORD STALWART_ACME_ACCESS_KEY FORGEJO_SMTP_PASSWORD
if [[ -n "${STALWART_API_KEY}" || -n "${SES_SMTP_USER}" ]]; then
  write_secret_file "${SECRETS_DIR}/stalwart.env" "$(
    cat <<EOF
STALWART_PUBLIC_URL=https://mail.${DOMAIN_NAME}
STALWART_API_KEY=${STALWART_API_KEY}
SES_SMTP_USER=${SES_SMTP_USER}
SES_SMTP_PASSWORD=${SES_SMTP_PASSWORD}
STALWART_S3_ACCESS_KEY=${STALWART_S3_ACCESS_KEY}
STALWART_S3_SECRET_KEY=${STALWART_S3_SECRET_KEY}
STALWART_ACME_ACCESS_KEY=${STALWART_ACME_ACCESS_KEY}
STALWART_ACME_SECRET_KEY=${STALWART_ACME_SECRET_KEY}
EOF
  )"
fi

SFTPGO_ADMIN_PASSWORD="$(ssm_val "${SSM_PREFIX}/sftpgo/admin_password")"
SFTPGO_SMTP_PASSWORD="$(ssm_val "${SSM_PREFIX}/sftpgo/smtp_password")"
export SFTPGO_SMTP_PASSWORD
if [[ -n "${SFTPGO_ADMIN_PASSWORD}" ]]; then
  write_secret_file "${SECRETS_DIR}/sftpgo.env" "$(
    cat <<EOF
AWS_REGION=${AWS_REGION}
SFTPGO_DEFAULT_ADMIN_PASSWORD=${SFTPGO_ADMIN_PASSWORD}
SFTPGO_SMTP__PASSWORD=${SFTPGO_SMTP_PASSWORD}
EOF
  )"
fi

LINKDING_SUPERUSER_PASSWORD="$(ssm_val "${SSM_PREFIX}/linkding/superuser_password")"
if [[ -n "${LINKDING_SUPERUSER_PASSWORD}" ]]; then
  write_secret_file "${SECRETS_DIR}/linkding.env" "$(
    cat <<EOF
LD_SUPERUSER_NAME=admin
LD_SUPERUSER_PASSWORD=${LINKDING_SUPERUSER_PASSWORD}
EOF
  )"
fi

ENTE_DB_PASSWORD="$(ssm_val "${SSM_PREFIX}/ente/db_password")"
ENTE_KEY_ENCRYPTION="$(ssm_val "${SSM_PREFIX}/ente/key_encryption")"
ENTE_KEY_HASH="$(ssm_val "${SSM_PREFIX}/ente/key_hash")"
ENTE_JWT_SECRET="$(ssm_val "${SSM_PREFIX}/ente/jwt_secret")"
ENTE_SMTP_PASSWORD="$(ssm_val "${SSM_PREFIX}/ente/smtp_password")"
export ENTE_DB_PASSWORD ENTE_KEY_ENCRYPTION ENTE_KEY_HASH ENTE_JWT_SECRET ENTE_SMTP_PASSWORD
if [[ -n "${ENTE_DB_PASSWORD}" ]]; then
  write_secret_file "${SECRETS_DIR}/postgres.env" "$(printf 'POSTGRES_PASSWORD=%s\n' "${ENTE_DB_PASSWORD}")"
fi

SYNCTHING_GUI_PASSWORD_BCRYPT="$(ssm_val "${SSM_PREFIX}/syncthing/gui_password_bcrypt")"
export SYNCTHING_GUI_PASSWORD_BCRYPT

# Render Blocky split-horizon DNS mapping dynamically from canonical SERVICE_HOSTNAMES
BLOCKY_CUSTOM_DNS_MAPPINGS=""
IFS=',' read -r -a HOST_LABELS <<<"${SERVICE_HOSTNAMES}"
for label in "${HOST_LABELS[@]}"; do
  BLOCKY_CUSTOM_DNS_MAPPINGS+="      ${label}.${DOMAIN_NAME}: 10.8.0.1"$'\n'
done
export BLOCKY_CUSTOM_DNS_MAPPINGS

# Render present service config templates into /etc/vixygrey-server/config/ (or secrets/ for secret-bearing configs)
if [[ -f "${SCRIPT_DIR}/config/blocky/config.yml.tmpl" ]]; then
  # shellcheck disable=SC2016
  envsubst '${DOMAIN_NAME} ${BLOCKY_CUSTOM_DNS_MAPPINGS}' <"${SCRIPT_DIR}/config/blocky/config.yml.tmpl" >"${CFG_DIR}/blocky/config.yml"
fi
if [[ -f "${SCRIPT_DIR}/config/caddy/Caddyfile.tmpl" ]]; then
  # shellcheck disable=SC2016
  envsubst '${DOMAIN_NAME}' <"${SCRIPT_DIR}/config/caddy/Caddyfile.tmpl" >"${CFG_DIR}/caddy/Caddyfile"
fi
if [[ -f "${SCRIPT_DIR}/config/forgejo/app.ini.tmpl" ]]; then
  # shellcheck disable=SC2016
  envsubst '${DOMAIN_NAME}' <"${SCRIPT_DIR}/config/forgejo/app.ini.tmpl" >"${CFG_DIR}/forgejo/app.ini"
fi
if [[ -f "${SCRIPT_DIR}/config/ntfy/server.yml.tmpl" ]]; then
  install -m 0600 -o root -g root /dev/null "${SECRETS_DIR}/ntfy-server.yml"
  # shellcheck disable=SC2016
  envsubst '${DOMAIN_NAME} ${NTFY_ADMIN_PASSWORD_HASH} ${NTFY_SERVER_PASSWORD_HASH} ${NTFY_SERVER_TOKEN}' \
    <"${SCRIPT_DIR}/config/ntfy/server.yml.tmpl" >"${SECRETS_DIR}/ntfy-server.yml"
fi
if [[ -f "${SCRIPT_DIR}/config/restic/excludes" ]]; then
  install -m 0644 "${SCRIPT_DIR}/config/restic/excludes" "${CFG_DIR}/restic/excludes"
fi
if [[ -f "${SCRIPT_DIR}/config/stalwart/config.json" && ! -f /srv/stalwart/etc/config.json ]]; then
  install -m 0640 -o 2000 -g 2000 "${SCRIPT_DIR}/config/stalwart/config.json" /srv/stalwart/etc/config.json
fi
if [[ -f "${SCRIPT_DIR}/config/stalwart/plan.ndjson.tmpl" ]]; then
  case "${AWS_REGION}" in
    us-west-2) STALWART_S3_REGION_ENUM="UsWest2" ;;
    us-west-1) STALWART_S3_REGION_ENUM="UsWest1" ;;
    us-east-1) STALWART_S3_REGION_ENUM="UsEast1" ;;
    us-east-2) STALWART_S3_REGION_ENUM="UsEast2" ;;
    *) STALWART_S3_REGION_ENUM="UsWest2" ;;
  esac
  if [[ -n "${STALWART_S3_ACCESS_KEY}" && -n "${STALWART_S3_SECRET_KEY}" ]]; then
    STALWART_S3_ACCESS_KEY_JSON="$(jq -nc '{ "@type": "EnvironmentVariable", variableName: "STALWART_S3_ACCESS_KEY" }')"
    STALWART_S3_SECRET_KEY_JSON="$(jq -nc '{ "@type": "EnvironmentVariable", variableName: "STALWART_S3_SECRET_KEY" }')"
  else
    STALWART_S3_ACCESS_KEY_JSON="$(jq -nc '{ "@type": "None" }')"
    STALWART_S3_SECRET_KEY_JSON="$(jq -nc '{ "@type": "None" }')"
  fi
  export STALWART_S3_REGION_ENUM STALWART_S3_ACCESS_KEY_JSON STALWART_S3_SECRET_KEY_JSON
  install -m 0600 -o root -g root /dev/null "${SECRETS_DIR}/stalwart-plan.ndjson"
  # shellcheck disable=SC2016
  envsubst '${DOMAIN_NAME} ${AWS_REGION} ${SES_REGION} ${HOSTED_ZONE_ID} ${BUCKET_PREFIX} ${STALWART_ACME_ACCESS_KEY} ${STALWART_S3_REGION_ENUM} ${STALWART_S3_ACCESS_KEY_JSON} ${STALWART_S3_SECRET_KEY_JSON} ${SES_SMTP_USER} ${FORGEJO_SMTP_PASSWORD} ${SFTPGO_SMTP_PASSWORD} ${ENTE_SMTP_PASSWORD}' \
    <"${SCRIPT_DIR}/config/stalwart/plan.ndjson.tmpl" >"${SECRETS_DIR}/stalwart-plan.ndjson"
fi
if [[ -f "${SCRIPT_DIR}/config/sftpgo/sftpgo.json.tmpl" ]]; then
  # shellcheck disable=SC2016
  envsubst '${DOMAIN_NAME} ${BUCKET_PREFIX} ${AWS_REGION}' \
    <"${SCRIPT_DIR}/config/sftpgo/sftpgo.json.tmpl" >"${CFG_DIR}/sftpgo/sftpgo.json"
fi
if [[ -f "${SCRIPT_DIR}/config/ente/museum.yaml.tmpl" ]]; then
  install -m 0600 -o root -g root /dev/null "${SECRETS_DIR}/museum.yaml"
  # shellcheck disable=SC2016
  envsubst '${DOMAIN_NAME} ${BUCKET_PREFIX} ${AWS_REGION} ${ENTE_DB_PASSWORD} ${ENTE_KEY_ENCRYPTION} ${ENTE_KEY_HASH} ${ENTE_JWT_SECRET} ${ENTE_SMTP_PASSWORD}' \
    <"${SCRIPT_DIR}/config/ente/museum.yaml.tmpl" >"${SECRETS_DIR}/museum.yaml"
fi

# ---------------------------------------------------------------------------
# Stage 6: WireGuard wg0 activation (reload peers in place when already active)
# ---------------------------------------------------------------------------
log "Stage 6: Configuring WireGuard wg0"
mkdir -p /etc/wireguard
chmod 700 /etc/wireguard
if [[ -n "${WG_SERVER_PRIVATE_KEY}" && -n "${WG_PEER_PHONE_PUBKEY}" ]]; then
  install -m 0600 -o root -g root /dev/null /etc/wireguard/wg0.conf
  # shellcheck disable=SC2016
  envsubst '${WG_SERVER_PRIVATE_KEY} ${WG_PEER_PHONE_PUBKEY} ${WG_PEER_DESKTOP_PUBKEY} ${WG_PEER_SPARE_PUBKEY}' \
    <"${SCRIPT_DIR}/wireguard/wg0.conf.tmpl" >/etc/wireguard/wg0.conf
  if wg show wg0 >/dev/null 2>&1; then
    wg syncconf wg0 <(wg-quick strip wg0)
  else
    systemctl enable --now wg-quick@wg0.service
  fi
else
  log "WARNING: WireGuard keys not yet seeded in SSM; skipping wg0 bring-up."
fi

# ---------------------------------------------------------------------------
# Stage 7: Host sshd bound strictly to 10.8.0.1:22 (disable Ubuntu ssh.socket)
# ---------------------------------------------------------------------------
log "Stage 7: Rebinding host sshd strictly to WireGuard 10.8.0.1:22"
SSH_HOST_ED25519="$(ssm_val "${SSM_PREFIX}/ssh/host_ed25519_key")"
if [[ -n "${SSH_HOST_ED25519}" ]]; then
  write_secret_file /etc/ssh/ssh_host_ed25519_key "${SSH_HOST_ED25519}"
  ssh-keygen -y -f /etc/ssh/ssh_host_ed25519_key >/etc/ssh/ssh_host_ed25519_key.pub
  chmod 644 /etc/ssh/ssh_host_ed25519_key.pub
fi

install -m 0644 "${SCRIPT_DIR}/ssh/sshd_config.d/10-vixygrey-server.conf" /etc/ssh/sshd_config.d/10-vixygrey-server.conf
mkdir -p /etc/systemd/system/ssh.service.d
cat >/etc/systemd/system/ssh.service.d/10-wireguard.conf <<'EOF'
[Unit]
Requires=wg-quick@wg0.service
After=wg-quick@wg0.service
EOF

systemctl disable --now ssh.socket 2>/dev/null || true
systemctl daemon-reload
if wg show wg0 >/dev/null 2>&1; then
  sshd -t
  systemctl enable --now ssh.service
  systemctl restart ssh.service
fi

# ---------------------------------------------------------------------------
# Stage 8: Isolated host nftables firewall (preserves Podman/netavark tables)
# ---------------------------------------------------------------------------
log "Stage 8: Rendering and loading isolated nftables ruleset (uplink=${UPLINK_IFACE})"
mkdir -p /etc/nftables.d
# shellcheck disable=SC2016
envsubst '${UPLINK_IFACE}' <"${SCRIPT_DIR}/nftables/selfhost.nft.tmpl" >/etc/nftables.d/vixygrey-server.nft
chmod 640 /etc/nftables.d/vixygrey-server.nft

cat >/etc/nftables.conf <<'EOF'
#!/usr/sbin/nft -f
# Intentionally omits global "flush ruleset" so Podman/netavark tables survive reload.
include "/etc/nftables.d/vixygrey-server.nft"
EOF
chmod 640 /etc/nftables.conf

nft -c -f /etc/nftables.conf
nft -f /etc/nftables.conf
systemctl enable nftables.service

# ---------------------------------------------------------------------------
# Stage 9: Render and install Podman Quadlets (with Forgejo PRIVATE_IP drop-in)
# ---------------------------------------------------------------------------
log "Stage 9: Installing Podman Quadlets and Forgejo private-IP publish drop-in"
mkdir -p "${QUADLET_DIR}"
shopt -s nullglob
for unit in "${SCRIPT_DIR}"/quadlets/*.network "${SCRIPT_DIR}"/quadlets/*.container; do
  install -m 0644 "${unit}" "${QUADLET_DIR}/$(basename "${unit}")"
done
for tmpl in "${SCRIPT_DIR}"/quadlets/*.tmpl; do
  out_name="$(basename "${tmpl%.tmpl}")"
  # shellcheck disable=SC2016
  envsubst '${DOMAIN_NAME} ${PRIVATE_IP} ${BUCKET_PREFIX} ${AWS_REGION}' <"${tmpl}" >"${QUADLET_DIR}/${out_name}"
  chmod 644 "${QUADLET_DIR}/${out_name}"
done

if [[ -f "${QUADLET_DIR}/forgejo.container" ]]; then
  mkdir -p "${QUADLET_DIR}/forgejo.container.d"
  cat >"${QUADLET_DIR}/forgejo.container.d/10-publish.conf" <<EOF
[Container]
PublishPort=${PRIVATE_IP}:22:2222/tcp
EOF
  chmod 644 "${QUADLET_DIR}/forgejo.container.d/10-publish.conf"
fi

if ls "${QUADLET_DIR}"/*.container "${QUADLET_DIR}"/*.network >/dev/null 2>&1; then
  /usr/libexec/podman/quadlet -dryrun >/dev/null
  systemctl daemon-reload
  if [[ -f "${QUADLET_DIR}/selfhosted.network" ]]; then
    systemctl start selfhosted-network.service
  fi
  for cfile in "${QUADLET_DIR}"/*.container; do
    svc_name="$(basename "${cfile%.container}").service"
    systemctl start "${svc_name}" || log "WARNING: ${svc_name} did not start cleanly (inspect journalctl -u ${svc_name})"
  done
  if [[ -f "${SECRETS_DIR}/stalwart-plan.ndjson" && -n "${STALWART_API_KEY:-}" ]] && systemctl is-active --quiet stalwart.service; then
    log "Applying declarative Stalwart 1.x configuration plan"
    for _ in $(seq 1 30); do
      if podman exec stalwart stalwart-cli --url "http://127.0.0.1:8080" --api-key "${STALWART_API_KEY}" get SystemSettings >/dev/null 2>&1; then
        break
      fi
      sleep 2
    done
    if podman exec -i stalwart stalwart-cli --url "http://127.0.0.1:8080" --api-key "${STALWART_API_KEY}" apply --file - <"${SECRETS_DIR}/stalwart-plan.ndjson"; then
      podman exec stalwart stalwart-cli --url "http://127.0.0.1:8080" --api-key "${STALWART_API_KEY}" create Action/ReloadSettings >/dev/null || true
    else
      log "WARNING: Stalwart plan apply failed (verify STALWART_API_KEY or initial recovery-mode bootstrap)."
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Stage 10: Install host sbin scripts and systemd timers
# ---------------------------------------------------------------------------
log "Stage 10: Installing host sbin scripts and systemd units/timers"
for sbin_script in "${SCRIPT_DIR}"/sbin/*.sh; do
  install -m 0750 -o root -g root "${sbin_script}" "/usr/local/sbin/$(basename "${sbin_script}")"
done
for unit_file in "${SCRIPT_DIR}"/systemd/*.service "${SCRIPT_DIR}"/systemd/*.timer; do
  install -m 0644 "${unit_file}" "/etc/systemd/system/$(basename "${unit_file}")"
done
systemctl daemon-reload
for timer_file in "${SCRIPT_DIR}"/systemd/*.timer; do
  systemctl enable --now "$(basename "${timer_file}")"
done

log "Bootstrap converged cleanly."
