{
  config,
  lib,
  pkgs,
  ports,
  hardening,
  ...
}:
let
  inherit (config.vesperine.site) domain;
  listenAddr = "127.0.0.1:${toString ports.loopback.miniflux}";
  minifluxCss = config.vesperine.theme.minifluxCss;

  themeSyncScript = pkgs.writeShellApplication {
    name = "vesperine-miniflux-theme-sync";
    runtimeInputs = [
      pkgs.curl
      pkgs.jq
      pkgs.coreutils
    ];
    text = ''
      set -euo pipefail

      BASE_URL="''${MINIFLUX_API_URL:-http://${listenAddr}}"
      CSS_FILE="${minifluxCss}"
      TARGET_THEME="dark_sans_serif"

      if [[ -z "''${ADMIN_USERNAME:-}" || -z "''${ADMIN_PASSWORD:-}" ]]; then
        echo "ADMIN_USERNAME and ADMIN_PASSWORD must be set via /run/secrets/miniflux-admin" >&2
        exit 1
      fi
      curl_auth() {
        local raw="''${ADMIN_USERNAME}:''${ADMIN_PASSWORD}"
        local escaped="''${raw//\\/\\\\}"
        escaped="''${escaped//\"/\\\"}"
        printf 'user = "%s"\n' "$escaped" | curl -fsS --max-time 15 -K - "$@"
      }

      # Bounded readiness wait for Miniflux loopback HTTP listener.
      ready=0
      for _ in $(seq 1 15); do
        if curl -fsS --max-time 2 "''${BASE_URL}/healthcheck" >/dev/null 2>&1; then
          ready=1
          break
        fi
        sleep 1
      done

      if [[ "$ready" -ne 1 ]]; then
        echo "Miniflux did not become ready at ''${BASE_URL}/healthcheck" >&2
        exit 1
      fi

      me_json="$(curl_auth "''${BASE_URL}/v1/me")"
      user_id="$(printf '%s' "$me_json" | jq -r '.id')"
      current_theme="$(printf '%s' "$me_json" | jq -r '.theme // ""')"
      current_css="$(printf '%s' "$me_json" | jq -r '.stylesheet // ""')"
      target_css="$(cat "$CSS_FILE")"

      if [[ "$current_theme" == "$TARGET_THEME" && "$current_css" == "$target_css" ]]; then
        echo "Miniflux Dracula-Sakura stylesheet already up to date for user ''${user_id}."
        exit 0
      fi

      payload="$(jq -n \
        --arg theme "$TARGET_THEME" \
        --rawfile css "$CSS_FILE" \
        '{ theme: $theme, stylesheet: $css }')"

      curl_auth \
        -X PUT \
        -H "Content-Type: application/json" \
        --data "$payload" \
        "''${BASE_URL}/v1/users/''${user_id}" >/dev/null

      echo "Applied Dracula-Sakura stylesheet to Miniflux user ''${user_id}."
    '';
  };

  syncHardening = hardening {
    memoryMax = "32M";
  };
in
{
  options.vesperine.miniflux.themeSyncScript = lib.mkOption {
    type = lib.types.package;
    readOnly = true;
    default = themeSyncScript;
    description = "Idempotent Miniflux API Dracula-Sakura stylesheet sync script (tested in nix flake check).";
  };

  config = {
    # Native Miniflux RSS reader on 127.0.0.1:8081 (distinct from Stalwart :8080), VPN-only via Caddy rss. (ADR-0021).
    # Native API (/v1/*), Fever API (/fever/), and Google Reader API (/reader/) are built-in.
    services.miniflux = {
      enable = true;
      createDatabaseLocally = true;
      adminCredentialsFile = "/run/secrets/miniflux-admin";

      config = {
        LISTEN_ADDR = listenAddr;
        BASE_URL = "https://rss.${domain}";
        RUN_MIGRATIONS = 1;
        CREATE_ADMIN = 1;
        WATCHDOG = 1;
        POLLING_FREQUENCY = 60;
        POLLING_PARSING_ERROR_LIMIT = 3;
        BATCH_SIZE = 50;
        LOG_LEVEL = "warning";
        TRUSTED_REVERSE_PROXY_NETWORKS = "127.0.0.1/32";
      };
    };

    systemd.services = {
      miniflux = {
        after = [ "selfhost-secrets.service" ];
        requires = [ "selfhost-secrets.service" ];
        unitConfig.OnFailure = [ "notify-ntfy@%n.service" ];

        serviceConfig = {
          DynamicUser = lib.mkForce false;
          User = "miniflux";
          Group = "miniflux";
          ProtectSystem = "strict";
          PrivateTmp = true;
          MemoryMax = "64M";
        };
      };

      # Idempotent post-switch stylesheet sync applying palette.json-derived Dracula-Sakura CSS (FR-THEME-001).
      miniflux-theme-sync = {
        description = "Idempotently apply Dracula-Sakura CSS stylesheet to Miniflux owner user";
        wantedBy = [ "multi-user.target" ];
        after = [
          "miniflux.service"
          "selfhost-secrets.service"
        ];
        requires = [
          "miniflux.service"
          "selfhost-secrets.service"
        ];
        partOf = [ "miniflux.service" ];
        restartTriggers = [ minifluxCss ];

        inherit (syncHardening) unitConfig;
        serviceConfig = syncHardening.serviceConfig // {
          Type = "oneshot";
          RemainAfterExit = true;
          User = "miniflux";
          Group = "miniflux";
          EnvironmentFile = "/run/secrets/miniflux-admin";
          ExecStart = "${themeSyncScript}/bin/vesperine-miniflux-theme-sync";
        };
      };
    };
  };
}
