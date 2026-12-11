{
  config,
  pkgs,
  hardening,
  ...
}:
let
  inherit (config.vesperine.site) bucketPrefix awsRegion;
  backupBucket = "${bucketPrefix}-ec2-backups";

  rusticProfile = pkgs.writeText "vesper-cloud-rustic.toml" ''
    [repository]
    repository = "opendal:s3"
    password-file = "/run/secrets/restic-password"

    [repository.options]
    bucket = "${backupBucket}"
    region = "${awsRegion}"
    root = "/"

    [backup]
    git-ignore = false
    one-file-system = false

    [[backup.snapshots]]
    sources = [
      "/srv/_dumps",
      "/srv/soft-serve/repos",
    ]
    globs = [
      "!**/*.db",
      "!**/*.db-wal",
      "!**/*.db-shm",
    ]

    [forget]
    prune = true
    keep-daily = 7
    keep-weekly = 4
    keep-monthly = 6
  '';

  notifyUnitScript = pkgs.writeShellApplication {
    name = "vesperine-notify-failure";
    runtimeInputs = [
      pkgs.curl
      pkgs.coreutils
    ];
    text = ''
      set -euo pipefail
      UNIT_NAME="''${1:-unknown}"
      TOKEN=""
      if [[ -r /run/secrets/ntfy-server-token ]]; then
        TOKEN="$(tr -d '\r\n' < /run/secrets/ntfy-server-token)"
      fi
      AUTH_ARGS=()
      if [[ -n "''${TOKEN}" ]]; then
        AUTH_ARGS=(-H "Authorization: Bearer ''${TOKEN}")
      fi
      curl -fsS --max-time 10 "''${AUTH_ARGS[@]}" \
        -H "Title: vesperine: unit failed (''${UNIT_NAME})" \
        -H "Priority: high" \
        -H "Tags: bat" \
        -d "systemd unit ''${UNIT_NAME} failed on vesperine. Inspect: journalctl -u ''${UNIT_NAME} -n 80" \
        "http://127.0.0.1:2586/alerts" >/dev/null 2>&1 || true
    '';
  };

  backupScript = pkgs.writeShellApplication {
    name = "vesperine-nightly-backup";
    runtimeInputs = [
      pkgs.rustic
      pkgs.sqlite
      pkgs.zstd
      pkgs.curl
      pkgs.awscli2
      pkgs.coreutils
      pkgs.systemd
      pkgs.jq
    ];
    text = ''
      set -Eeuo pipefail

      BACKUP_STATUS="failed"
      BACKUP_DETAIL="unexpected error"
      DUMP_DIR="/srv/_dumps"
      STATE_DIR="/var/lib/vesperine"
      mkdir -p "''${DUMP_DIR}" "''${STATE_DIR}"

      notify_ntfy() {
        local title="$1" body="$2" prio="$3" tags="$4"
        local token=""
        if [[ -r /run/secrets/ntfy-server-token ]]; then
          token="$(tr -d '\r\n' < /run/secrets/ntfy-server-token)"
        fi
        local auth_args=()
        if [[ -n "''${token}" ]]; then
          auth_args=(-H "Authorization: Bearer ''${token}")
        fi
        curl -fsS --max-time 15 "''${auth_args[@]}" \
          -H "Title: ''${title}" -H "Priority: ''${prio}" -H "Tags: ''${tags}" \
          -d "''${body}" "http://127.0.0.1:2586/alerts" >/dev/null 2>&1 || true
      }

      on_exit() {
        local rc=$?
        local now_utc
        now_utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
        if [[ "''${rc}" -eq 0 && "''${BACKUP_STATUS}" == "ok" ]]; then
          jq -n --arg ts "''${now_utc}" --arg sz "''${BACKUP_DETAIL}" --arg st "OK" \
            '{last_snapshot_utc:$ts, snapshot_size_human:$sz, status:$st}' \
            > "''${STATE_DIR}/backup-status.json.tmp"
          mv "''${STATE_DIR}/backup-status.json.tmp" "''${STATE_DIR}/backup-status.json"
          notify_ntfy "vesperine: Nightly backup succeeded" "Snapshot completed (''${BACKUP_DETAIL})." "low" "crescent_moon"
        else
          jq -n --arg ts "''${now_utc}" --arg sz "''${BACKUP_DETAIL}" --arg st "FAILED" \
            '{last_snapshot_utc:$ts, snapshot_size_human:$sz, status:$st}' \
            > "''${STATE_DIR}/backup-status.json.tmp"
          mv "''${STATE_DIR}/backup-status.json.tmp" "''${STATE_DIR}/backup-status.json"
          notify_ntfy "vesperine: Nightly backup failed (exit ''${rc})" "''${BACKUP_DETAIL}" "high" "bat"
        fi
      }
      trap on_exit EXIT

      # 1. Safe online SQLite backups (soft-serve & ntfy)
      BACKUP_DETAIL="dumping SQLite databases"
      if [[ -f /srv/soft-serve/soft-serve.db ]]; then
        sqlite3 /srv/soft-serve/soft-serve.db ".backup ''${DUMP_DIR}/soft-serve.db"
      fi
      if [[ -f /srv/ntfy/user.db ]]; then
        sqlite3 /srv/ntfy/user.db ".backup ''${DUMP_DIR}/ntfy-user.db"
      fi

      # 2. Shared PostgreSQL cluster dump (Ente, Miniflux, Atuin) when active
      BACKUP_DETAIL="dumping PostgreSQL cluster"
      if systemctl is-active --quiet postgresql.service && command -v pg_dumpall >/dev/null 2>&1; then
        su -s /bin/sh postgres -c "pg_dumpall" | zstd -q -T0 -o "''${DUMP_DIR}/postgresql-all.sql.zst.tmp"
        mv "''${DUMP_DIR}/postgresql-all.sql.zst.tmp" "''${DUMP_DIR}/postgresql-all.sql.zst"
      fi

      # 3. Run rustic backup + forget --prune (NEVER auto-init repository; init is a one-time runbook step)
      BACKUP_DETAIL="running rustic backup"
      rustic -P /etc/rustic/vesper-cloud.toml backup
      BACKUP_DETAIL="running rustic forget --prune"
      rustic -P /etc/rustic/vesper-cloud.toml forget --prune

      # 4. Emit CloudWatch BackupSuccess=1 heartbeat metric (NFR-BKP-001)
      BACKUP_DETAIL="publishing CloudWatch BackupSuccess heartbeat"
      aws cloudwatch put-metric-data \
        --region "${awsRegion}" \
        --namespace "VesperCloud" \
        --metric-name "BackupSuccess" \
        --value 1 \
        --unit Count

      DUMP_SIZE="$(du -sh "''${DUMP_DIR}" /srv/soft-serve/repos 2>/dev/null | awk '{s=$1} END{print s}')"
      BACKUP_DETAIL="''${DUMP_SIZE:-unknown}"
      BACKUP_STATUS="ok"
    '';
  };

  verifyScript = pkgs.writeShellApplication {
    name = "vesperine-weekly-restic-verify";
    runtimeInputs = [
      pkgs.restic
      pkgs.curl
      pkgs.coreutils
      pkgs.jq
    ];
    text = ''
      set -Eeuo pipefail

      export RESTIC_REPOSITORY="s3:s3.${awsRegion}.amazonaws.com/${backupBucket}"
      export RESTIC_PASSWORD_FILE="/run/secrets/restic-password"
      STATE_DIR="/var/lib/vesperine"
      mkdir -p "''${STATE_DIR}"

      VERIFY_OK=0
      on_exit() {
        local rc=$?
        local now_utc
        now_utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
        local status="FAILED"
        if [[ "''${rc}" -eq 0 && "''${VERIFY_OK}" -eq 1 ]]; then
          status="OK"
        fi
        jq -n --arg ts "''${now_utc}" --arg tool "restic check 5%" --arg st "''${status}" \
          '{last_verify_utc:$ts, tool:$tool, status:$st}' \
          > "''${STATE_DIR}/verify-status.json.tmp"
        mv "''${STATE_DIR}/verify-status.json.tmp" "''${STATE_DIR}/verify-status.json"
      }
      trap on_exit EXIT

      restic snapshots --last >/dev/null
      restic check --read-data-subset=5%
      VERIFY_OK=1
    '';
  };

  verifyHardening = hardening {
    memoryMax = "256M";
    readWritePaths = [ "/var/lib/vesperine" ];
    notifyOnFailure = true;
  };
in
{
  environment = {
    systemPackages = [
      pkgs.rustic
      pkgs.restic
    ];
    etc."rustic/vesper-cloud.toml".source = rusticProfile;
  };

  systemd = {
    tmpfiles.rules = [
      "d /srv/_dumps 0750 root backup -"
    ];

    # Generic OnFailure notification template referenced by all hardened services.
    services."notify-ntfy@" = {
      description = "Send high-priority failure alert to loopback ntfy for %i";
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${notifyUnitScript}/bin/vesperine-notify-failure %i";
      };
    };

    # Nightly rustic backup holding a systemd shutdown inhibitor against 05:30 UTC kernel reboots (M13).
    services.backup = {
      description = "Nightly rustic encrypted backup to S3 with shutdown inhibitor";
      after = [
        "network-online.target"
        "selfhost-secrets.service"
      ];
      wants = [ "network-online.target" ];
      unitConfig.OnFailure = [ "notify-ntfy@%n.service" ];
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${pkgs.systemd}/bin/systemd-inhibit --what=shutdown --who=vesper-backup --why='Nightly S3 backup in progress' ${backupScript}/bin/vesperine-nightly-backup";
        MemoryMax = "384M";
        Nice = 10;
        IOSchedulingClass = "idle";
      };
    };

    timers.backup = {
      description = "Run nightly rustic S3 backup at 03:15 UTC";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "*-*-* 03:15:00 UTC";
        Persistent = true;
      };
    };

    # Independent weekly restic verification of rustic-written snapshots (ADR-0018 C1).
    services.backup-verify = {
      description = "Weekly independent restic check --read-data-subset=5% verification";
      after = [
        "network-online.target"
        "selfhost-secrets.service"
      ];
      wants = [ "network-online.target" ];
      inherit (verifyHardening) unitConfig;
      serviceConfig = verifyHardening.serviceConfig // {
        Type = "oneshot";
        ExecStart = "${verifyScript}/bin/vesperine-weekly-restic-verify";
      };
    };

    timers.backup-verify = {
      description = "Run weekly independent restic repository verification every Sunday 04:00 UTC";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "Sun *-*-* 04:00:00 UTC";
        Persistent = true;
      };
    };
  };
}
