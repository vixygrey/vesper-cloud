{
  config,
  lib,
  pkgs,
  ports,
  ...
}:
let
  inherit (config.vesperine.site) domain;

  # Flake-managed server-side pre-receive hook rejecting non-fast-forward (force-push) updates
  # and default-branch deletion on protected repositories (secrets, vault, chezmoi).
  preReceiveHook = pkgs.writeShellApplication {
    name = "vesperine-soft-serve-pre-receive";
    runtimeInputs = [ pkgs.git ];
    text = ''
      set -euo pipefail

      ZERO_OID="0000000000000000000000000000000000000000"
      while read -r old_oid new_oid ref_name; do
        case "''${ref_name}" in
          refs/heads/main|refs/heads/master)
            if [[ "''${new_oid}" == "''${ZERO_OID}" ]]; then
              echo "REJECTED: Deleting protected default branch ''${ref_name} is prohibited on vesperine." >&2
              exit 1
            fi
            if [[ "''${old_oid}" != "''${ZERO_OID}" ]]; then
              if ! git merge-base --is-ancestor "''${old_oid}" "''${new_oid}"; then
                echo "REJECTED: Non-fast-forward push to protected branch ''${ref_name} is prohibited on vesperine." >&2
                exit 1
              fi
            fi
            ;;
        esac
      done
    '';
  };

  # Optional allowlisted post-receive GitHub mirror hook (disabled unless repo name is listed).
  postReceiveMirrorHook = pkgs.writeShellApplication {
    name = "vesperine-soft-serve-post-receive-mirror";
    runtimeInputs = [ pkgs.git ];
    text = ''
      set -euo pipefail

      ALLOWLIST="/etc/vesperine/soft-serve/mirror-allowlist"
      if [[ ! -r "''${ALLOWLIST}" ]]; then
        exit 0
      fi

      REPO_NAME="$(basename "''${PWD}" .git)"
      if grep -Fxq "''${REPO_NAME}" "''${ALLOWLIST}"; then
        if git remote get-url github-mirror >/dev/null 2>&1; then
          git push --mirror github-mirror >/dev/null 2>&1 || true
        fi
      fi
    '';
  };

  welcomeReadme = pkgs.writeText "vesperine-soft-serve-welcome.md" ''
    # 🌙 vesperine · private git sanctum

    VPN-only Git hosting (`git.${domain}:22` SSH · `https://git.${domain}` HTTPS).

    ## Protected repositories
    - `secrets` — encrypted Git-synced secret manager vault (non-FF and deletion blocked)
    - `vault` — Obsidian notes and bookmarks vault (non-FF and deletion blocked)
    - `chezmoi` — workstation dotfiles (non-FF and deletion blocked)

    ## Access model
    - Anonymous access is disabled (`no-access`).
    - Every device uses a dedicated collaborator account scoped strictly to the repositories it needs.
  '';
in
{
  # Expose hook derivation for `nix flake check` bare-repo integration test.
  options.vesperine.softServe.preReceiveHook = lib.mkOption {
    type = lib.types.package;
    readOnly = true;
    default = preReceiveHook;
    description = "Server-side Git pre-receive hook blocking force-push and branch deletion.";
  };

  config = {
    services.soft-serve = {
      enable = true;
      settings = {
        name = "vesperine";
        log_format = "text";
        ssh = {
          listen_addr = "10.8.0.1:${toString ports.vpn.softServeSsh}";
          public_url = "ssh://git.${domain}:${toString ports.vpn.softServeSsh}";
          max_timeout = 30;
          idle_timeout = 120;
        };
        http = {
          listen_addr = "127.0.0.1:${toString ports.loopback.softServeHttp}";
          public_url = "https://git.${domain}";
        };
        git = {
          enabled = false;
        };
        stats = {
          listen_addr = "127.0.0.1:23233";
        };
        db = {
          driver = "sqlite";
          data_source = "/srv/soft-serve/soft-serve.db?_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)";
        };
        # No anonymous access; admin key is injected at runtime from /run/secrets/soft-serve-admin-pubkey.
        initial_admin_keys = [ ];
      };
    };

    environment.etc = {
      "vesperine/soft-serve/hooks/pre-receive".source =
        "${preReceiveHook}/bin/vesperine-soft-serve-pre-receive";
      "vesperine/soft-serve/hooks/post-receive-mirror".source =
        "${postReceiveMirrorHook}/bin/vesperine-soft-serve-post-receive-mirror";
      "vesperine/soft-serve/WELCOME.md".source = welcomeReadme;
    };

    systemd = {
      tmpfiles.rules = [
        "d /srv/soft-serve 0750 soft-serve soft-serve -"
        "d /srv/soft-serve/repos 0750 soft-serve soft-serve -"
      ];

      services.soft-serve = {
        after = [
          "wireguard-wg0.service"
          "selfhost-secrets.service"
        ];
        wants = [
          "wireguard-wg0.service"
          "selfhost-secrets.service"
        ];
        unitConfig.OnFailure = [ "notify-ntfy@%n.service" ];

        environment = {
          SOFT_SERVE_DATA_PATH = lib.mkForce "/srv/soft-serve";
          SOFT_SERVE_INITIAL_ADMIN_KEYS_FILE = "/run/secrets/soft-serve-admin-pubkey";
        };

        serviceConfig = {
          DynamicUser = lib.mkForce false;
          User = "soft-serve";
          Group = "soft-serve";
          WorkingDirectory = lib.mkForce "/srv/soft-serve";
          ReadWritePaths = [ "/srv/soft-serve" ];
          ExecPaths = lib.mkForce "/srv/soft-serve/repos";
          AmbientCapabilities = lib.mkForce [ "CAP_NET_BIND_SERVICE" ];
          CapabilityBoundingSet = lib.mkForce [ "CAP_NET_BIND_SERVICE" ];
          MemoryMax = lib.mkDefault "64M";
          # Install flake-managed pre-receive protection hook onto protected bare repos on start.
          ExecStartPre = pkgs.writeShellScript "soft-serve-sync-hooks" ''
            set -euo pipefail
            for repo in secrets vault chezmoi; do
              HOOK_DIR="/srv/soft-serve/repos/''${repo}.git/hooks"
              if [[ -d "/srv/soft-serve/repos/''${repo}.git" ]]; then
                mkdir -p "''${HOOK_DIR}"
                ln -sfn /etc/vesperine/soft-serve/hooks/pre-receive "''${HOOK_DIR}/pre-receive"
              fi
            done
          '';
        };
      };
    };
  };
}
