{ pkgs, ... }:
{
  # Mount /run/secrets on tmpfs so runtime secrets never touch disk or /nix/store (NFR-SEC-008).
  fileSystems."/run/secrets" = {
    device = "tmpfs";
    fsType = "tmpfs";
    options = [
      "nosuid"
      "nodev"
      "noexec"
      "mode=0750"
      "size=16M"
    ];
  };

  # Materializes SSM /vesper-cloud/secrets/* (isolated from CI-writable /vesper-cloud/deploy/*)
  # onto tmpfs /run/secrets with atomic mode 0400 and pinned service UID ownership (ADR-0021).
  systemd.services.selfhost-secrets = {
    description = "Materialize SSM /vesper-cloud/secrets/* onto tmpfs /run/secrets via vesperine";
    wantedBy = [ "multi-user.target" ];
    after = [
      "network-online.target"
      "run-secrets.mount"
    ];
    wants = [ "network-online.target" ];
    requires = [ "run-secrets.mount" ];

    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      UMask = "0077";
      ExecStart = "${pkgs.vesperine}/bin/vesperine secrets --prefix /vesper-cloud/secrets --output-dir /run/secrets";
    };
  };
}
