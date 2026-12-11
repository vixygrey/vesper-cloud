{
  config,
  lib,
  ports,
  ...
}:
let
  inherit (config.vesperine.site) domain awsRegion alertEmail;
  errorPagesDir = config.vesperine.theme.errorPagesDir;

  vpnGateSnippet = ''
    @offvpn not remote_ip 10.8.0.0/24
    handle @offvpn {
      error 404
    }
  '';

  errorHandlerSnippet = ''
    handle_errors {
      root * ${errorPagesDir}
      @err403 expression {http.error.status_code} == 403
      handle @err403 {
        rewrite * /403.html
        file_server
      }
      @err404 expression {http.error.status_code} == 404
      handle @err404 {
        rewrite * /404.html
        file_server
      }
      @err502 expression {http.error.status_code} == 502 || {http.error.status_code} == 503
      handle @err502 {
        rewrite * /502.html
        file_server
      }
      rewrite * /maintenance.html
      file_server
    }
  '';
in
{
  # Wildcard *.${domain} TLS certificate obtained strictly via Route 53 ACME DNS-01 (ADR-0021).
  # CT logs expose only *.${domain}, never internal VPN-only subdomains.
  security.acme = {
    acceptTerms = true;
    defaults = {
      email = alertEmail;
      dnsProvider = "route53";
      extraLegoFlags = [ "--dns.resolvers=1.1.1.1:53" ];
    };
    certs."${domain}" = {
      domain = "*.${domain}";
      extraDomainNames = [ domain ];
      group = "caddy";
      reloadServices = [ "caddy.service" ];
    };
  };

  systemd.services."acme-${domain}".environment = {
    AWS_REGION = awsRegion;
    AWS_SDK_LOAD_CONFIG = "1";
  };

  # Reverse proxy strictly on :443/tcp (no HTTP port 80, no HTTP/3 UDP 443, no access logs).
  services.caddy = {
    enable = true;
    httpPort = null;
    httpsPort = ports.public.https;
    dataDir = "/srv/caddy";
    globalConfig = ''
      auto_https disable_redirects
      grace_period 10s
      servers {
        protocols h1 h2
      }
    '';

    # NFR-PRIV-001: zero Caddy access logs (no IP or request logging anywhere).
    logFormat = "level ERROR";

    virtualHosts = {
      # Public mail frontend: allowlists strictly public JMAP/DAV/auth/well-known + /healthz/live;
      # gates /admin* and / to WireGuard 10.8.0.0/24 only (returning 404 off-VPN).
      "mail.${domain}" = {
        useACMEHost = domain;
        logFormat = null;
        logFormat = null;
        extraConfig = ''
          redir /.well-known/caldav /dav/cal/ 301
          redir /.well-known/carddav /dav/card/ 301

          @public_mail {
            path /.well-known/* /jmap* /dav/* /auth/* /healthz/live
          }
          @vpn {
            remote_ip 10.8.0.0/24
          }

          handle @public_mail {
            reverse_proxy 127.0.0.1:${toString ports.loopback.stalwartHttp} {
              header_up X-Forwarded-For {remote_host}
            }
          }

          handle @vpn {
            reverse_proxy 127.0.0.1:${toString ports.loopback.stalwartHttp} {
              header_up X-Forwarded-For {remote_host}
            }
          }

          handle {
            error 404
          }

          ${errorHandlerSnippet}
        '';
      };

      # Public ntfy push relay (UnifiedPush + authenticated agents/alerts/digest topics).
      "ntfy.${domain}" = {
        useACMEHost = domain;
        logFormat = null;
        extraConfig = ''
          reverse_proxy 127.0.0.1:${toString ports.loopback.ntfy} {
            flush_interval -1
            header_up X-Forwarded-For {remote_host}
          }
          ${errorHandlerSnippet}
        '';
      };

      # Public HTTPS mail autoconfig (optional, read-only).
      "autoconfig.${domain}" = {
        useACMEHost = domain;
        logFormat = null;
        extraConfig = ''
          reverse_proxy 127.0.0.1:${toString ports.loopback.stalwartHttp} {
            header_up X-Forwarded-For {remote_host}
          }
          ${errorHandlerSnippet}
        '';
      };

      # VPN-only soft-serve HTTPS Git (Obsidian mobile Git / HTTPS clients).
      "git.${domain}" = {
        useACMEHost = domain;
        logFormat = null;
        extraConfig = ''
          ${vpnGateSnippet}
          reverse_proxy 127.0.0.1:${toString ports.loopback.softServeHttp} {
            header_up X-Forwarded-For {remote_host}
          }
          ${errorHandlerSnippet}
        '';
      };

      # VPN-only Miniflux RSS reader (127.0.0.1:8081).
      "rss.${domain}" = {
        useACMEHost = domain;
        logFormat = null;
        extraConfig = ''
          ${vpnGateSnippet}
          reverse_proxy 127.0.0.1:${toString ports.loopback.miniflux} {
            header_up X-Forwarded-For {remote_host}
          }
          ${errorHandlerSnippet}
        '';
      };

      # VPN-only Ente API (museum, 127.0.0.1:8082; unbuffered streaming uploads).
      "photos-api.${domain}" = {
        useACMEHost = domain;
        logFormat = null;
        extraConfig = ''
          ${vpnGateSnippet}
          reverse_proxy 127.0.0.1:${toString ports.loopback.enteMuseum} {
            flush_interval -1
            header_up X-Forwarded-For {remote_host}
          }
          ${errorHandlerSnippet}
        '';
      };

      # VPN-only Atuin encrypted shell history sync (127.0.0.1:8888).
      "atuin.${domain}" = {
        useACMEHost = domain;
        logFormat = null;
        extraConfig = ''
          ${vpnGateSnippet}
          reverse_proxy 127.0.0.1:${toString ports.loopback.atuin} {
            header_up X-Forwarded-For {remote_host}
          }
          ${errorHandlerSnippet}
        '';
      };
    };
  };

  systemd = {
    tmpfiles.rules = [
      "d /srv/caddy 0750 caddy caddy -"
    ];

    services.caddy = {
      after = [
        "network-online.target"
        "acme-${domain}.service"
      ];
      unitConfig.OnFailure = [ "notify-ntfy@%n.service" ];
      serviceConfig = {
        MemoryMax = lib.mkDefault "64M";
        ReadWritePaths = [ "/srv/caddy" ];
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
