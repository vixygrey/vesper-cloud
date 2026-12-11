{
  description = "vesperine (vesper-cloud): declarative NixOS host flake for AWS Graviton";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

    home-manager = {
      url = "github:nix-community/home-manager/release-26.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    linux-setup = {
      url = "github:vixygrey/vixygrey-linux-setup";
      flake = false;
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      home-manager,
      ...
    }@inputs:
    let
      supportedSystems = [
        "aarch64-linux"
        "x86_64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs supportedSystems;
      ports = import ./nix/lib/ports.nix { inherit (nixpkgs) lib; };
      hostnames = import ./nix/lib/hostnames.nix { inherit (nixpkgs) lib; };
      hardening = import ./nix/lib/hardening.nix;
      flakeRev = self.shortRev or self.dirtyShortRev or "dev";
      vesperineOverlay = _final: prev: {
        vesperine = prev.callPackage ./nix/pkgs/vesperine.nix { };
        stalwart-1x = prev.callPackage ./nix/pkgs/stalwart.nix { };
      };

      serverSystem = nixpkgs.lib.nixosSystem {
        system = "aarch64-linux";
        specialArgs = {
          inherit
            inputs
            ports
            hostnames
            hardening
            flakeRev
            ;
        };
        modules = [
          { nixpkgs.overlays = [ vesperineOverlay ]; }
          "${nixpkgs}/nixos/maintainers/scripts/ec2/amazon-image.nix"
          home-manager.nixosModules.home-manager
          ./nix/hosts/server
        ];
      };
    in
    {
      lib = {
        inherit ports hostnames hardening;
      };

      packages = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          vesperine = pkgs.callPackage ./nix/pkgs/vesperine.nix { };
        in
        {
          inherit vesperine;
          default = vesperine;
        }
      );

      nixosConfigurations = {
        server = serverSystem;
        vesperine = serverSystem;
      };

      formatter = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        pkgs.writeShellApplication {
          name = "vesperine-nixfmt";
          runtimeInputs = [
            pkgs.nixfmt
            pkgs.findutils
          ];
          text = ''
            mapfile -t nix_files < <(find flake.nix nix -name '*.nix' -type f | sort)
            exec nixfmt "$@" "''${nix_files[@]}"
          '';
        }
      );

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              nixfmt
              statix
              deadnix
            ];
          };
        }
      );

      checks = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          serverCfg = serverSystem.config;
        in
        {
          ports-unique =
            assert ports.assertValid;
            pkgs.runCommand "check-ports-unique" { } ''
              echo "Loopback and VPN port registry validated (zero collisions)." > "$out"
            '';

          hostnames-valid =
            assert hostnames.assertValid;
            pkgs.runCommand "check-hostnames-valid" { } ''
              echo "Tagged service hostnames validated." > "$out"
            '';

          theme-and-no-hardcoded-hex =
            let
              errorPages = serverCfg.vesperine.theme.errorPagesDir;
              minifluxCss = serverCfg.vesperine.theme.minifluxCss;
            in
            pkgs.runCommand "check-theme-and-no-hardcoded-hex" { } ''
              set -euo pipefail
              if grep -rnE '#[0-9a-fA-F]{6}\b' ${./nix}; then
                echo "ERROR: Hard-coded hex color found under nix/; derive colors from theme/palette.json." >&2
                exit 1
              fi
              for page in 403.html 404.html 502.html maintenance.html; do
                test -s "${errorPages}/$page"
                if grep -qiE '<script|https?://' "${errorPages}/$page"; then
                  echo "ERROR: External asset or script found in $page" >&2
                  exit 1
                fi
              done
              test -s "${minifluxCss}"
              echo "Theme artifacts and zero-hardcoded-hex check passed." > "$out"
            '';

          server-invariants =
            assert serverCfg.networking.hostName == "vesperine";
            assert serverCfg.virtualisation.amazon-init.enable == false;
            assert serverCfg.services.amazon-ssm-agent.enable == true;
            assert serverCfg.system.autoUpgrade.enable == false;
            assert serverCfg.boot.loader.grub.configurationLimit == 10;
            assert serverCfg.services.openssh.settings.PermitRootLogin == "no";
            assert serverCfg.networking.nftables.enable == true;
            assert
              serverCfg.services.openssh.listenAddresses == [
                {
                  addr = "10.8.0.1";
                  port = ports.vpn.sshd;
                }
              ];
            assert serverCfg.services.caddy.httpPort == null;
            assert serverCfg.services.ntfy-sh.environmentFile == "/run/secrets/ntfy.env";
            pkgs.runCommand "check-server-invariants" { } ''
              echo "Evaluated vesperine NixOS config: ${builtins.unsafeDiscardStringContext serverCfg.system.build.toplevel.drvPath}" > "$out"
            '';

          # Verify zero ntfy tokens or password hashes enter /nix/store (NFR-SEC-008, H2).
          ntfy-zero-store-secrets =
            let
              ntfyCfgFile = serverCfg.environment.etc."ntfy/server.yml".source;
            in
            pkgs.runCommand "check-ntfy-zero-store-secrets" { } ''
              set -euo pipefail
              if grep -E '(auth-users|auth-tokens|tk_|\$2[aby]\$)' "${ntfyCfgFile}"; then
                echo "ERROR: Secret material leaked into /etc/ntfy/server.yml in /nix/store!" >&2
                exit 1
              fi
              grep -Fq 'auth-default-access: deny-all' "${ntfyCfgFile}"
              grep -Fq '127.0.0.1:${toString ports.loopback.ntfy}' "${ntfyCfgFile}"
              echo "ntfy server.yml is free of secrets and tokens." > "$out"
            '';

          # Validate generated Caddyfile syntax & directives with `caddy validate` (FR-NET-004).
          caddy-config-validate =
            let
              caddyCfgFile = serverCfg.services.caddy.configFile;
            in
            pkgs.runCommand "check-caddy-config-validate"
              {
                nativeBuildInputs = [
                  pkgs.caddy
                  pkgs.openssl
                ];
              }
              ''
                set -euo pipefail
                WORKDIR="$(mktemp -d)"
                openssl req -x509 -newkey rsa:2048 -nodes \
                  -keyout "$WORKDIR/key.pem" \
                  -out "$WORKDIR/cert.pem" \
                  -days 1 -subj "/CN=*.example.com" >/dev/null 2>&1
                cp "$WORKDIR/cert.pem" "$WORKDIR/fullchain.pem"
                sed "s|/var/lib/acme/example.com|$WORKDIR|g" "${caddyCfgFile}" > "$WORKDIR/Caddyfile"
                caddy validate --config "$WORKDIR/Caddyfile" --adapter caddyfile
                grep -Fq '/healthz/live' "$WORKDIR/Caddyfile"
                grep -Fq '127.0.0.1:${toString ports.loopback.stalwartHttp}' "$WORKDIR/Caddyfile"
                grep -Fq '127.0.0.1:${toString ports.loopback.miniflux}' "$WORKDIR/Caddyfile"
                grep -Fq '127.0.0.1:${toString ports.loopback.enteMuseum}' "$WORKDIR/Caddyfile"
                grep -Fq '127.0.0.1:${toString ports.loopback.atuin}' "$WORKDIR/Caddyfile"
                grep -Fq '127.0.0.1:${toString ports.loopback.softServeHttp}' "$WORKDIR/Caddyfile"
                grep -Fq '127.0.0.1:${toString ports.loopback.ntfy}' "$WORKDIR/Caddyfile"
                grep -Fq 'remote_ip 10.8.0.0/24' "$WORKDIR/Caddyfile"
                echo "Caddyfile validated cleanly with caddy validate." > "$out"
              '';

          # Test soft-serve pre-receive hook on a throwaway bare repo: allow FF, block force-push & branch deletion.
          soft-serve-pre-receive-hook =
            let
              hookBin = "${serverCfg.vesperine.softServe.preReceiveHook}/bin/vesperine-soft-serve-pre-receive";
            in
            pkgs.runCommand "check-soft-serve-pre-receive-hook"
              {
                nativeBuildInputs = [ pkgs.git ];
              }
              ''
                set -euo pipefail
                export HOME="$(mktemp -d)"
                git config --global user.name "ci-test"
                git config --global user.email "ci@example.com"
                git config --global init.defaultBranch main

                BARE="$HOME/secrets.git"
                WORK="$HOME/work"
                git init --bare "$BARE"
                ln -s "${hookBin}" "$BARE/hooks/pre-receive"

                git clone "$BARE" "$WORK"
                cd "$WORK"
                echo "v1" > vault.age
                git add vault.age
                git commit -m "initial"
                git push -u origin main

                # 1. Normal fast-forward push must succeed
                echo "v2" > vault.age
                git commit -am "ff update"
                git push origin main

                # 2. Force-push (non-fast-forward) must be rejected
                git reset --hard HEAD~1
                echo "rewritten" > vault.age
                git commit -am "rewrite history"
                if git push --force origin main; then
                  echo "ERROR: pre-receive hook allowed force-push to main!" >&2
                  exit 1
                fi

                # 3. Deleting default branch must be rejected
                if git push origin :main; then
                  echo "ERROR: pre-receive hook allowed deleting main!" >&2
                  exit 1
                fi

                echo "soft-serve pre-receive hook verified (FF allowed, force-push and branch deletion blocked)." > "$out"
              '';
        }
      );
    };
}
