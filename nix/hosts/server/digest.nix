{
  pkgs,
  hardening,
  flakeRev,
  ...
}:
let
  digestHardening = hardening {
    memoryMax = "96M";
    readWritePaths = [ "/var/lib/yozakura" ];
    notifyOnFailure = true;
  };
in
{
  # Record current flake revision for `yozakura digest` and `yozakura motd`.
  environment = {
    etc."yozakura-flake-rev".text = "${flakeRev}\n";

    # Dynamic plain-ANSI Dracula-Sakura MOTD on interactive SSH login (10.8.0.1:2222).
    interactiveShellInit = ''
      if [ -t 1 ] && [ -x "${pkgs.yozakura}/bin/yozakura" ]; then
        "${pkgs.yozakura}/bin/yozakura" motd || true
      fi
    '';
  };

  systemd = {
    tmpfiles.rules = [
      "d /var/lib/yozakura 0750 root root -"
    ];

    services.yozakura-digest = {
      description = "Weekly yozakura Markdown status, backup, cert, and cost digest to loopback ntfy";
      after = [
        "network-online.target"
        "selfhost-secrets.service"
      ];
      wants = [ "network-online.target" ];

      inherit (digestHardening) unitConfig;

      serviceConfig = digestHardening.serviceConfig // {
        Type = "oneshot";
        ExecStart = "${pkgs.yozakura}/bin/yozakura digest --token-file /run/secrets/ntfy-server-token";
      };
    };

    timers.yozakura-digest = {
      description = "Run weekly yozakura digest every Sunday evening UTC";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "Sun *-*-* 23:00:00 UTC";
        Persistent = true;
        RandomizedDelaySec = "5m";
      };
    };
  };
}
