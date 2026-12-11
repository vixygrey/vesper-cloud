{
  pkgs,
  hardening,
  flakeRev,
  ...
}:
let
  digestHardening = hardening {
    memoryMax = "96M";
    readWritePaths = [ "/var/lib/vesperine" ];
    notifyOnFailure = true;
  };
in
{
  # Record current flake revision for `vesperine digest` and `vesperine motd`.
  environment = {
    etc."vesperine-flake-rev".text = "${flakeRev}\n";

    # Dynamic plain-ANSI Dracula-Sakura MOTD on interactive SSH login (10.8.0.1:2222).
    interactiveShellInit = ''
      if [ -t 1 ] && [ -x "${pkgs.vesperine}/bin/vesperine" ]; then
        "${pkgs.vesperine}/bin/vesperine" motd || true
      fi
    '';
  };

  systemd = {
    tmpfiles.rules = [
      "d /var/lib/vesperine 0750 root root -"
    ];

    services.vesperine-digest = {
      description = "Weekly vesperine Markdown status, backup, cert, and cost digest to loopback ntfy";
      after = [
        "network-online.target"
        "selfhost-secrets.service"
      ];
      wants = [ "network-online.target" ];

      inherit (digestHardening) unitConfig;

      serviceConfig = digestHardening.serviceConfig // {
        Type = "oneshot";
        ExecStart = "${pkgs.vesperine}/bin/vesperine digest --token-file /run/secrets/ntfy-server-token";
      };
    };

    timers.vesperine-digest = {
      description = "Run weekly vesperine digest every Sunday evening UTC";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "Sun *-*-* 23:00:00 UTC";
        Persistent = true;
        RandomizedDelaySec = "5m";
      };
    };
  };
}
