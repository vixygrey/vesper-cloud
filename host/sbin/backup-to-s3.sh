#!/usr/bin/env bash
set -Eeuo pipefail

# Nightly encrypted S3 backup pipeline via rustic + independent weekly restic check
# (NFR-BKP-001, SDS §5.1, ADR-0018 C1).
# Shipped in Phase 1 so the Forgejo secrets repository is backed up from day one,
# and automatically includes Phase 2-4 application dumps as services come online.
#
# Reliability invariants:
# - Never auto-initializes the repository (one-time runbook step prevents masking IAM/network errors).
# - Runs under systemd-inhibit (--what=shutdown) so unattended-upgrades cannot interrupt prune.
# - Uses rustic (/etc/rustic/vixygrey-server.toml, OpenDAL S3 IMDSv2) for backup + forget/prune.
# - Retains Ubuntu apt restic for independent weekly 5% data integrity checks on the same repo format.
# - Publishes CloudWatch heartbeat and ntfy loopback alerts via vixygrey-agent (zero host AWS CLI/curl).
# - Uses Stalwart 1.x online RocksDB checkpoint backup (zero mail downtime).

# shellcheck source=/dev/null
source /etc/vixygrey-server/host.env
if [[ -f /etc/vixygrey-server/secrets/stalwart.env ]]; then
  # shellcheck source=/dev/null
  source /etc/vixygrey-server/secrets/stalwart.env
fi

AGENT_BIN="/usr/local/bin/vixygrey-agent"
RUSTIC_BIN="/usr/local/bin/rustic"
RUSTIC_PROFILE="/etc/rustic/vixygrey-server.toml"

export RESTIC_REPOSITORY="s3:https://s3.${AWS_REGION}.amazonaws.com/${BUCKET_PREFIX}-ec2-backups"
export RESTIC_PASSWORD_FILE="/etc/vixygrey-server/secrets/restic.password"

DUMP_DIR="/srv/_dumps"
mkdir -p "${DUMP_DIR}"
BACKUP_OK=0

notify_ntfy() {
  local priority="$1"
  local title="$2"
  local msg="$3"
  if [[ ! -x "${AGENT_BIN}" || ! -f /etc/vixygrey-server/secrets/ntfy-alert.env ]]; then
    return 0
  fi
  "${AGENT_BIN}" notify \
    --priority "${priority}" \
    --title "${title}" \
    --message "${msg}" >/dev/null || true
}

on_exit() {
  local rc=$?
  if [[ "${rc}" -ne 0 || "${BACKUP_OK}" -ne 1 ]]; then
    notify_ntfy "high" "Backup Failed" "backup-to-s3.sh exited with code ${rc} on ${DOMAIN_NAME}"
  fi
}
trap on_exit EXIT

# 1. Verify repository is initialized and reachable via rustic (NEVER auto-init)
"${RUSTIC_BIN}" -P "${RUSTIC_PROFILE}" snapshots >/dev/null
# 2. Application-consistent SQLite dumps (Forgejo, ntfy, SFTPGo, Linkding, FreshRSS, Syncthing 2.x)
for db_pair in \
  "forgejo:/srv/forgejo/data/forgejo.db" \
  "ntfy-cache:/srv/ntfy/cache.db" \
  "ntfy-user:/srv/ntfy/user.db" \
  "sftpgo:/srv/sftpgo/sftpgo.db" \
  "linkding:/srv/linkding/db.sqlite3"; do
  name="${db_pair%%:*}"
  path="${db_pair#*:}"
  if [[ -f "${path}" ]]; then
    sqlite3 "${path}" ".backup '${DUMP_DIR}/${name}.sqlite3'"
  fi
done

for app_dir in /srv/freshrss /srv/syncthing; do
  if [[ -d "${app_dir}" ]]; then
    while IFS= read -r db_file; do
      safe_name="$(printf '%s' "${db_file#/srv/}" | tr '/' '_')"
      sqlite3 "${db_file}" ".backup '${DUMP_DIR}/${safe_name}'"
    done < <(find "${app_dir}" \( -name "*.sqlite" -o -name "*.db" \) -type f)
  fi
done

# 3. Postgres dump (Ente)
if podman container exists postgres >/dev/null 2>&1; then
  podman exec postgres pg_dumpall -U ente | zstd -q -f -o "${DUMP_DIR}/ente-postgres.sql.zst"
fi

# 4. Stalwart 1.x built-in online RocksDB checkpoint backup (zero downtime)
if systemctl is-active --quiet stalwart.service; then
  mkdir -p "${DUMP_DIR}/stalwart"
  rm -rf "${DUMP_DIR}/stalwart/"*
  podman exec stalwart stalwart-cli --url "http://127.0.0.1:8080" \
    --api-key "${STALWART_API_KEY}" \
    create Task/StoreMaintenance \
    --field maintenanceType=backup \
    --field "status={\"@type\":\"Pending\",\"due\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}"
  # Wait up to 120s for manifest.json (written last upon verified completion)
  for _ in $(seq 1 60); do
    if grep -q . < <(find "${DUMP_DIR}/stalwart" -maxdepth 2 -name "manifest.json"); then
      break
    fi
    sleep 2
  done
  grep -q . < <(find "${DUMP_DIR}/stalwart" -maxdepth 2 -name "manifest.json")
fi

sync

# 5. Rustic snapshot and retention (keep-daily=7, keep-weekly=4, keep-monthly=6, prune=true)
"${RUSTIC_BIN}" -P "${RUSTIC_PROFILE}" backup
"${RUSTIC_BIN}" -P "${RUSTIC_PROFILE}" forget

# 6. Independent weekly 5% data integrity verification via apt restic (Sundays)
if [[ "$(date -u +%u)" == "7" ]]; then
  restic check --read-data-subset=5%
fi

# 7. Publish CloudWatch heartbeat metric and low-priority ntfy notification via vixygrey-agent
"${AGENT_BIN}" metric put \
  --name "BackupSuccess" \
  --value 1 \
  --unit "Count"

BACKUP_OK=1
notify_ntfy "low" "Backup Succeeded" "Nightly rustic snapshot completed for ${DOMAIN_NAME}"
