#!/usr/bin/env bash
set -Eeuo pipefail

# Nightly encrypted S3 backup pipeline via restic (NFR-BKP-001, SDS §5.1).
# Shipped in Phase 1 so the Forgejo secrets repository is backed up from day one,
# and automatically includes Phase 2-4 application dumps as services come online.
#
# Reliability invariants:
# - Never auto-initializes the restic repo (one-time runbook step prevents masking IAM/network errors).
# - Runs under systemd-inhibit (--what=shutdown) so unattended-upgrades cannot interrupt prune.
# - Alerts via ntfy loopback (http://127.0.0.1:2586/alerts) so Caddy TLS redirects never drop alerts.
# - Uses Stalwart 1.x online RocksDB checkpoint backup (zero mail downtime).

# shellcheck source=/dev/null
source /etc/vixygrey-server/host.env
# shellcheck source=/dev/null
source /etc/vixygrey-server/secrets/ntfy-alert.env
if [[ -f /etc/vixygrey-server/secrets/stalwart.env ]]; then
  # shellcheck source=/dev/null
  source /etc/vixygrey-server/secrets/stalwart.env
fi

export RESTIC_REPOSITORY="s3:https://s3.${AWS_REGION}.amazonaws.com/${BUCKET_PREFIX}-ec2-backups"
export RESTIC_PASSWORD_FILE="/etc/vixygrey-server/secrets/restic.password"

DUMP_DIR="/srv/_dumps"
mkdir -p "${DUMP_DIR}"
BACKUP_OK=0

notify_ntfy() {
  local priority="$1"
  local title="$2"
  local msg="$3"
  if [[ -z "${NTFY_TOKEN:-}" ]]; then
    return 0
  fi
  curl -fsS --max-time 10 \
    -H "Authorization: Bearer ${NTFY_TOKEN}" \
    -H "Title: ${title}" \
    -H "Priority: ${priority}" \
    -d "${msg}" \
    "http://127.0.0.1:2586/alerts" >/dev/null || true
}

on_exit() {
  local rc=$?
  if [[ "${rc}" -ne 0 || "${BACKUP_OK}" -ne 1 ]]; then
    notify_ntfy "high" "Backup Failed" "backup-to-s3.sh exited with code ${rc} on ${DOMAIN_NAME}"
  fi
}
trap on_exit EXIT

# 1. Verify repository is initialized and reachable (NEVER auto-init)
restic snapshots --latest 1 >/dev/null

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
  podman exec stalwart stalwart-cli --url "https://mail.${DOMAIN_NAME}" \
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

# 5. Restic snapshot and retention
restic backup /srv /etc/wireguard /etc/containers/systemd /etc/vixygrey-server \
  --exclude-file=/etc/vixygrey-server/config/restic/excludes \
  --tag automated

restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune

# 6. Weekly 5% data integrity verification (Sundays)
if [[ "$(date -u +%u)" == "7" ]]; then
  restic check --read-data-subset=5%
fi

# 7. Publish CloudWatch heartbeat metric and low-priority ntfy notification
aws cloudwatch put-metric-data \
  --region "${AWS_REGION}" \
  --namespace "VixygreyServer" \
  --metric-name "BackupSuccess" \
  --value 1

BACKUP_OK=1
notify_ntfy "low" "Backup Succeeded" "Nightly restic snapshot completed for ${DOMAIN_NAME}"
