{ lib, ports, ... }:
{
  # Native Atuin shell history sync server on 127.0.0.1:8888, VPN-only via Caddy atuin. (ADR-0021).
  # Shell history is end-to-end encrypted client-side; openRegistration stays false post-signup.
  services.atuin = {
    enable = true;
    host = "127.0.0.1";
    port = ports.loopback.atuin;
    openFirewall = false;
    openRegistration = false;
    database.createLocally = true;
  };

  systemd.services.atuin = {
    unitConfig.OnFailure = [ "notify-ntfy@%n.service" ];

    serviceConfig = {
      DynamicUser = lib.mkForce false;
      User = "atuin";
      Group = "atuin";
      ProtectSystem = lib.mkForce "strict";
      MemoryMax = "64M";
    };
  };
}
