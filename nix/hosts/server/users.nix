{
  inputs,
  lib,
  ports,
  ...
}:
let
  # Explicit pinned static UIDs/GIDs preserve /srv/<service> ownership across instance rebuilds (FR-HOST-001).
  pinnedServiceUsers = {
    stalwart = {
      uid = 2001;
      home = "/srv/stalwart";
    };
    soft-serve = {
      uid = 2002;
      home = "/srv/soft-serve";
    };
    ntfy-sh = {
      uid = 2003;
      home = "/srv/ntfy";
    };
    blocky = {
      uid = 2004;
      home = "/var/empty";
    };
    caddy = {
      uid = lib.mkForce 2005;
      home = "/srv/caddy";
    };
    postgres = {
      uid = lib.mkForce 2006;
      home = lib.mkForce "/srv/postgresql/16";
    };
    ente = {
      uid = 2007;
      home = "/srv/ente";
    };
    miniflux = {
      uid = 2008;
      home = "/var/empty";
    };
    atuin = {
      uid = 2009;
      home = "/var/empty";
    };
    backup = {
      uid = 2010;
      home = "/srv/_dumps";
    };
  };
in
{
  users = {
    mutableUsers = false;
    # Admin SSH authorized keys are materialized at runtime from SSM into /run/secrets
    # so no personal public keys or device identifiers are committed to this public repo.
    allowNoPasswordLogin = true;
    groups = {
      vesperine.gid = 1000;
    }
    // lib.mapAttrs (_name: spec: { gid = spec.uid; }) pinnedServiceUsers;

    users = {
      vesperine = {
        isNormalUser = true;
        uid = 1000;
        group = "vesperine";
        extraGroups = [
          "wheel"
          "systemd-journal"
        ];
        home = "/home/vesperine";
        description = "vesperine host administrator";
      };
    }
    // lib.mapAttrs (name: spec: {
      isSystemUser = true;
      inherit (spec) uid home;
      group = name;
    }) pinnedServiceUsers;
  };
  security.sudo.wheelNeedsPassword = false;

  # Host admin sshd listens strictly on the WireGuard VPN interface on port 2222 (ADR-0021).
  # soft-serve takes 10.8.0.1:22; public TCP 22 is completely closed.
  services.openssh = {
    enable = true;
    openFirewall = false;
    listenAddresses = [
      {
        addr = "10.8.0.1";
        port = ports.vpn.sshd;
      }
    ];
    authorizedKeysFiles = lib.mkForce [ "/run/secrets/ssh-admin-authorized-keys" ];
    hostKeys = [
      {
        path = "/run/secrets/ssh-host-ed25519-key";
        type = "ed25519";
      }
    ];
    settings = {
      PermitRootLogin = lib.mkForce "no";
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      AllowUsers = [ "vesperine" ];
      X11Forwarding = false;
      AllowTcpForwarding = false;
    };
  };

  systemd.services.sshd = {
    after = [
      "wireguard-wg0.service"
      "selfhost-secrets.service"
    ];
    wants = [
      "wireguard-wg0.service"
      "selfhost-secrets.service"
    ];
  };

  # Home Manager applies the owner's Dracula-Sakura Starship, btop, and bat configs from linux-setup (FR-THEME-001).
  home-manager = {
    useGlobalPkgs = true;
    useUserPackages = true;
    users.vesperine = {
      home.stateVersion = "26.11";

      programs = {
        bash.enable = true;
        starship = {
          enable = true;
          enableBashIntegration = true;
        };
        btop.enable = true;
        bat.enable = true;
      };

      xdg.configFile = {
        "starship.toml".source = "${inputs.linux-setup}/dotfiles/.config/starship.toml";
        "btop/btop.conf".source = "${inputs.linux-setup}/dotfiles/.config/btop/btop.conf";
        "btop/themes/dracula-sakura.theme".source =
          "${inputs.linux-setup}/dotfiles/.config/btop/themes/dracula-sakura.theme";
        "bat/config".source = "${inputs.linux-setup}/dotfiles/.config/bat/config";
        "bat/themes/Dracula-Sakura.tmTheme".source =
          "${inputs.linux-setup}/dotfiles/.config/bat/themes/Dracula-Sakura.tmTheme";
      };
    };
  };
}
