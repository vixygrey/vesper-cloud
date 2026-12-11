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
            pkgs.runCommand "check-server-invariants" { } ''
              echo "Evaluated vesperine NixOS config: ${builtins.unsafeDiscardStringContext serverCfg.system.build.toplevel.drvPath}" > "$out"
            '';
        }
      );
    };
}
