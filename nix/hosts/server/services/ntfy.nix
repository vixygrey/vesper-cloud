{
  config,
  lib,
  ports,
  ...
}:
let
  inherit (config.vesperine.site) domain;
in
{
  # Non-secret ntfy settings only. Zero tokens or password hashes enter /nix/store (NFR-SEC-008, H2).
  # Declarative users, ACLs (*:up*:write-only, server on alerts/digest, desktop write-only on agents/alerts),
  # and plaintext access tokens are injected strictly from tmpfs /run/secrets/ntfy.env via environmentFile.
  services.ntfy-sh = {
    enable = true;
    environmentFile = "/run/secrets/ntfy.env";
    settings = {
      base-url = "https://ntfy.${domain}";
      listen-http = "127.0.0.1:${toString ports.loopback.ntfy}";
      behind-proxy = true;
      auth-file = "/srv/ntfy/user.db";
      auth-default-access = "deny-all";
      enable-signup = false;
      enable-login = true;
      cache-file = "/srv/ntfy/cache.db";
      cache-duration = "12h";
      attachment-cache-dir = "/srv/ntfy/attachments";
      attachment-total-size-limit = "50M";
      attachment-file-size-limit = "10M";
      attachment-expiry-duration = "3h";
      keepalive-interval = "45s";
    };
  };

  systemd = {
    tmpfiles.rules = [
      "d /srv/ntfy 0750 ntfy-sh ntfy-sh -"
      "d /srv/ntfy/attachments 0750 ntfy-sh ntfy-sh -"
    ];

    services.ntfy-sh = {
      after = [ "selfhost-secrets.service" ];
      wants = [ "selfhost-secrets.service" ];
      serviceConfig = {
        DynamicUser = lib.mkForce false;
        User = "ntfy-sh";
        Group = "ntfy-sh";
        ReadWritePaths = [ "/srv/ntfy" ];
        MemoryMax = lib.mkDefault "48M";
        ProtectHome = true;
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
        PrivateDevices = true;
        RestrictNamespaces = true;
        LockPersonality = true;
        RestrictRealtime = true;
      };
    };
  };
}
