{ lib, pkgs, ... }:
{
  imports = [
    ./site.nix
    ./hardware-ec2.nix
    ./users.nix
    ./firewall.nix
    ./wireguard.nix
    ./secrets.nix
    ./theme.nix
    ./digest.nix
    ./backup.nix
    ./services/blocky.nix
    ./services/caddy.nix
    ./services/soft-serve.nix
    ./services/ntfy.nix
    ./services/stalwart.nix
    ./services/postgresql.nix
    ./services/miniflux.nix
    ./services/atuin.nix
  ];
  networking.hostName = lib.mkForce "vesperine";
  time.timeZone = "UTC";

  # All updates arrive through reviewed flake.lock PRs + CI binary cache + Selfhost-Switch.
  system.autoUpgrade.enable = false;

  # Retain the last 10 bootable generations for instant rollback (FR-HOST-003).
  boot.loader.grub.configurationLimit = 10;

  nix = {
    settings = {
      experimental-features = [
        "nix-command"
        "flakes"
      ];
      auto-optimise-store = true;
      trusted-users = [
        "root"
        "vesperine"
      ];
    };

    gc = {
      automatic = true;
      dates = "weekly";
      options = "--delete-older-than 30d";
    };
  };

  services = {
    # Explicitly required for Selfhost-Switch and break-glass SSM Session Manager (ADR-0020).
    amazon-ssm-agent.enable = true;

    # Authoritative time sync locked to Amazon Time Sync Service (NFR-OPS-004).
    chrony = {
      enable = true;
      servers = [ "169.254.169.123" ];
      serverOption = "iburst";
      extraConfig = ''
        server 169.254.169.123 prefer iburst minpoll 4 maxpoll 4
      '';
    };

    # Privacy-bounded journal retention (NFR-PRIV-001).
    journald.settings.Journal = {
      SystemMaxUse = "256M";
      MaxRetentionSec = "14day";
    };
  };
  environment.systemPackages = with pkgs; [
    vesperine
    git
    jq
    curl
    sqlite
    zstd
    wireguard-tools
  ];
  system.stateVersion = "26.11";
}
