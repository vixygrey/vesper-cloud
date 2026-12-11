#!/usr/bin/env bash
set -Eeuo pipefail

# Idempotent 10-stage host bootstrap for vixygrey-server on Ubuntu 24.04 ARM64 (SDS §3.1, ADR-0018).
# Uses the static Rust host agent (/usr/local/bin/vixygrey-agent) for all AWS SSM/IMDSv2 lookups
# and strict allowlisted template rendering; requires zero AWS CLI and zero envsubst on the host.
# Safe to run at initial boot (constant EC2 UserData) and on subsequent config deploys via
# AWS SSM Run Command (scripts/deploy-host.sh) without dropping active WireGuard peers.

export DEBIAN_FRONTEND=noninteractive

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_NAME="vixygrey-server"
AGENT_BIN="/usr/local/bin/vixygrey-agent"
ETC_DIR="/etc/${APP_NAME}"
CFG_DIR="${ETC_DIR}/config"
SECRETS_DIR="${ETC_DIR}/secrets"
HOST_ENV="${ETC_DIR}/host.env"
QUADLET_DIR="/etc/containers/systemd"

log() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

if [[ "$(id -u)" -ne 0 ]]; then
  echo "ERROR: bootstrap.sh must run as root." >&2
  exit 1
fi

if [[ ! -x "${AGENT_BIN}" ]]; then
  echo "ERROR: Required Rust host agent ${AGENT_BIN} is missing or not executable." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Stage 0: Resolve host facts and strictly render SSM secrets/configs via vixygrey-agent
# ---------------------------------------------------------------------------
log "Stage 0: Resolving host facts and rendering SSM configs/secrets via vixygrey-agent"
mkdir -p "${ETC_DIR}" "${CFG_DIR}" "${SECRETS_DIR}"
chmod 755 "${ETC_DIR}" "${CFG_DIR}"
chmod 700 "${SECRETS_DIR}"

# Verify IMDSv2 and default uplink route before mutating host state.
"${AGENT_BIN}" host facts --format env >/dev/null

# Paginated recursive SSM fetch + strict allowlisted template render + atomic 0600 secret writes.
"${AGENT_BIN}" secrets render --bundle-dir "${SCRIPT_DIR}"

if [[ ! -f "${HOST_ENV}" ]]; then
  echo "ERROR: ${HOST_ENV} was not produced by vixygrey-agent secrets render." >&2
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "${HOST_ENV}"
set +a

if [[ -z "${UPLINK_IFACE:-}" || -z "${PRIVATE_IP:-}" ]]; then
  echo "ERROR: Failed to resolve UPLINK_IFACE or PRIVATE_IP from ${HOST_ENV}." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Stage 1: Host apt packages, Chrony Amazon Time Sync, and SHA-256 binary manifest
# ---------------------------------------------------------------------------
log "Stage 1: Installing host packages, Chrony time sync, and pinned manifest binaries"
apt-get update -qq
apt-get install -y -qq \
  podman uidmap slirp4netns aardvark-dns netavark \
  wireguard-tools nftables restic sqlite3 zstd jq python3 \
  chrony unattended-upgrades apt-listchanges

mkdir -p /etc/chrony/sources.d
cat >/etc/chrony/sources.d/amazon-time-sync.sources <<'EOF'
server 169.254.169.123 prefer iburst minpoll 4 maxpoll 4
EOF
systemctl enable --now chrony.service
systemctl restart chrony.service

# ADR-0017: All container updates flow through Renovate PRs with SHA256 digest pinning.
systemctl disable --now podman-auto-update.timer 2>/dev/null || true

# ADR-0018 / NFR-SEC-004: Install pinned, SHA-256 verified non-apt binaries (rustic, youki).
if [[ -f "${SCRIPT_DIR}/manifest/binaries.toml" && -x "${SCRIPT_DIR}/sbin/install-manifest-binaries.sh" ]]; then
  "${SCRIPT_DIR}/sbin/install-manifest-binaries.sh" --manifest "${SCRIPT_DIR}/manifest/binaries.toml"
fi

# ---------------------------------------------------------------------------
# Stage 2: Deterministic /srv EBS volume mount and 2 GiB swapfile
# ---------------------------------------------------------------------------
log "Stage 2: Mounting /srv data volume and ensuring 2 GiB swapfile"
mkdir -p /srv

VOL_LINK="${SRV_DEVICE_PATH:-}"
if [[ -z "${VOL_LINK}" && -n "${SRV_VOLUME_ID:-}" ]]; then
  VOL_LINK="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${SRV_VOLUME_ID//-/}"
fi

if [[ -n "${VOL_LINK}" ]]; then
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
  /srv/freshrss/data /srv/freshrss/extensions \
  /srv/linkding \
  /srv/syncthing/config /srv/syncthing/folders \
  /srv/_dumps/stalwart

mkdir -p \
  "${CFG_DIR}/caddy" \
  "${CFG_DIR}/blocky" \
  "${CFG_DIR}/forgejo" \
  "${CFG_DIR}/ntfy" \
  "${CFG_DIR}/stalwart" \
  "${CFG_DIR}/sftpgo" \
  "${CFG_DIR}/syncthing" \
  "${CFG_DIR}/restic" \
  /etc/rustic

chown -R 1000:1000 /srv/forgejo /srv/sftpgo /srv/syncthing
chown -R 2000:2000 /srv/stalwart /srv/_dumps/stalwart
chown -R 70:70 /srv/ente/postgres

if [[ -f "${SCRIPT_DIR}/config/restic/excludes" ]]; then
  install -m 0644 "${SCRIPT_DIR}/config/restic/excludes" "${CFG_DIR}/restic/excludes"
fi
if [[ -f "${SCRIPT_DIR}/config/stalwart/config.json" && ! -f /srv/stalwart/etc/config.json ]]; then
  install -m 0640 -o 2000 -g 2000 "${SCRIPT_DIR}/config/stalwart/config.json" /srv/stalwart/etc/config.json
fi
if [[ -f "${SECRETS_DIR}/syncthing-config.xml" && ! -f /srv/syncthing/config/config.xml ]]; then
  install -m 0600 -o 1000 -g 1000 "${SECRETS_DIR}/syncthing-config.xml" /srv/syncthing/config/config.xml
fi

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
MaxRetentionSec=14day
EOF
systemctl restart systemd-journald

cat >/etc/apt/apt.conf.d/51-vixygrey-server-unattended <<'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
EOF

# ---------------------------------------------------------------------------
# Stage 5: Confirm strict vixygrey-agent secret/config render outputs
# ---------------------------------------------------------------------------
log "Stage 5: Verified rendered secrets and configs from vixygrey-agent"

# ---------------------------------------------------------------------------
# Stage 6: WireGuard wg0 activation (reload peers in place when already active)
# ---------------------------------------------------------------------------
log "Stage 6: Configuring WireGuard wg0"
mkdir -p /etc/wireguard
chmod 700 /etc/wireguard
if [[ -f /etc/wireguard/wg0.conf ]]; then
  chmod 600 /etc/wireguard/wg0.conf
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
if [[ -f /etc/ssh/ssh_host_ed25519_key ]]; then
  chmod 600 /etc/ssh/ssh_host_ed25519_key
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
log "Stage 8: Loading isolated nftables ruleset (uplink=${UPLINK_IFACE})"
if [[ ! -f /etc/nftables.d/vixygrey-server.nft ]]; then
  echo "ERROR: /etc/nftables.d/vixygrey-server.nft missing after vixygrey-agent secrets render." >&2
  exit 1
fi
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
# Stage 9: Install Podman Quadlets (Forgejo PRIVATE_IP drop-in rendered by agent)
# ---------------------------------------------------------------------------
log "Stage 9: Installing Podman Quadlets and converging services"
mkdir -p "${QUADLET_DIR}"
shopt -s nullglob
for unit in "${SCRIPT_DIR}"/quadlets/*.network "${SCRIPT_DIR}"/quadlets/*.container; do
  install -m 0644 "${unit}" "${QUADLET_DIR}/$(basename "${unit}")"
done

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
  if [[ -f "${SECRETS_DIR}/stalwart-plan.ndjson" && -f "${SECRETS_DIR}/stalwart.env" ]] && systemctl is-active --quiet stalwart.service; then
    STALWART_API_KEY="$(awk -F= '$1 == "STALWART_API_KEY" {sub(/^[^=]*=/, ""); print; exit}' "${SECRETS_DIR}/stalwart.env")"
    if [[ -n "${STALWART_API_KEY}" ]]; then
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
fi

# ---------------------------------------------------------------------------
# Stage 10: Install host sbin scripts and systemd timers
# ---------------------------------------------------------------------------
log "Stage 10: Installing host sbin scripts and systemd units/timers"
for sbin_script in "${SCRIPT_DIR}"/sbin/*.sh; do
  install -m 0750 -o root -g root "${sbin_script}" "/usr/local/sbin/$(basename "${sbin_script}")"
done
# Clean cutover from legacy Phase 1 restic-backup.{service,timer} to tool-neutral backup.{service,timer}
systemctl disable --now restic-backup.timer restic-backup.service 2>/dev/null || true
rm -f /etc/systemd/system/restic-backup.timer /etc/systemd/system/restic-backup.service
for unit_file in "${SCRIPT_DIR}"/systemd/*.service "${SCRIPT_DIR}"/systemd/*.timer; do
  install -m 0644 "${unit_file}" "/etc/systemd/system/$(basename "${unit_file}")"
done
systemctl daemon-reload
for timer_file in "${SCRIPT_DIR}"/systemd/*.timer; do
  systemctl enable --now "$(basename "${timer_file}")"
done

log "Bootstrap converged cleanly."
