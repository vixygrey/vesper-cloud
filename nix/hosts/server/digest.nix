{
  pkgs,
  hardening,
  flakeRev,
  ...
}:
let
  digestHardening = hardening {
    memoryMax = "96M";
    readWritePaths = [ "/var/lib/wych" ];
    notifyOnFailure = true;
  };
in
{
  # Record current flake revision for `wych digest` and `wych motd`.
  environment = {
    etc."wych-flake-rev".text = "${flakeRev}\n";

    # Dynamic plain-ANSI Dracula-Sakura MOTD on interactive SSH login (10.8.0.1:2222).
    interactiveShellInit = ''
      if [ -t 1 ] && [ -x "${pkgs.wych}/bin/wych" ]; then
        "${pkgs.wych}/bin/wych" motd || true
      fi
    '';
  };

  systemd = {
    tmpfiles.rules = [
      "d /var/lib/wych 0750 root root -"
    ];

    services.wych-digest = {
      description = "Weekly wych Markdown status, backup, cert, and cost digest to loopback ntfy";
      after = [
        "network-online.target"
        "selfhost-secrets.service"
      ];
      wants = [ "network-online.target" ];

      inherit (digestHardening) unitConfig;

      serviceConfig = digestHardening.serviceConfig // {
        Type = "oneshot";
        ExecStart = "${pkgs.wych}/bin/wych digest --token-file /run/secrets/ntfy-server-token";
      };
    };

    timers.wych-digest = {
      description = "Run weekly wych digest every Sunday evening UTC";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "Sun *-*-* 23:00:00 UTC";
        Persistent = true;
        RandomizedDelaySec = "5m";
      };
    };
  };
}
