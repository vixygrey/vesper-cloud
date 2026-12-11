{
  config,
  lib,
  ports,
  ...
}:
let
  uplink = config.vesperine.network.uplinkInterface;
in
{
  options.vesperine.network.uplinkInterface = lib.mkOption {
    type = lib.types.str;
    default = "ens5";
    description = "Primary EC2 uplink network interface name (e.g. ens5 on AWS Nitro instances).";
  };

  config = {
    # Native NixOS nftables owns the complete host firewall cleanly (ADR-0020, ADR-0021).
    networking.firewall.enable = false;
    networking.nftables = {
      enable = true;
      tables.vesperine = {
        family = "inet";
        content = ''
          chain input {
            type filter hook input priority 0; policy drop;

            ct state established,related accept
            ct state invalid drop
            iifname "lo" accept

            # WireGuard VPN peers (10.8.0.0/24): sshd (:2222), soft-serve (:22), Blocky (:53), reverse proxy (:443)
            iifname "wg0" ip saddr 10.8.0.0/24 accept

            # Public inbound edge (6 rules total: mail + HTTPS 443 + WireGuard; NO public TCP 22 or 80)
            iifname "${uplink}" tcp dport { ${toString ports.public.smtp}, ${toString ports.public.https}, ${toString ports.public.smtps}, ${toString ports.public.submission}, ${toString ports.public.imaps} } accept
            iifname "${uplink}" udp dport ${toString ports.public.wireguard} accept

            # Essential rate-limited ICMP
            ip protocol icmp icmp type { echo-request, destination-unreachable, time-exceeded } limit rate 10/second accept
          }

          chain forward {
            type filter hook forward priority 0; policy drop;

            ct state established,related accept
            ct state invalid drop

            # VPN internet egress only (zero public container DNAT)
            iifname "wg0" oifname "${uplink}" ip saddr 10.8.0.0/24 accept
          }

          chain postrouting {
            type nat hook postrouting priority srcnat; policy accept;

            # Masquerade VPN egress strictly on the uplink interface so 10.8.0.x is preserved to local services
            ip saddr 10.8.0.0/24 oifname "${uplink}" masquerade
          }
        '';
      };
    };
  };
}
