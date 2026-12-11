{ lib }:
let
  # Single canonical source matching CDK's tagged serviceHostnames (ADR-0021).
  # "public" entries get Route 53 A records + Blocky 10.8.0.1 mappings.
  # "vpn" entries exist ONLY in Blocky split-horizon DNS (never in Route 53 or CT logs).
  entries = [
    {
      name = "mail";
      exposure = "public";
    }
    {
      name = "ntfy";
      exposure = "public";
    }
    {
      name = "git";
      exposure = "vpn";
    }
    {
      name = "rss";
      exposure = "vpn";
    }
    {
      name = "photos-api";
      exposure = "vpn";
    }
    {
      name = "atuin";
      exposure = "vpn";
    }
  ];

  allNames = map (e: e.name) entries;
  publicNames = map (e: e.name) (builtins.filter (e: e.exposure == "public") entries);
  vpnNames = map (e: e.name) (builtins.filter (e: e.exposure == "vpn") entries);

  blockyMapping =
    domain: vpnIp:
    builtins.listToAttrs (
      map (name: {
        name = "${name}.${domain}";
        value = vpnIp;
      }) allNames
    );
  uniqueNames = builtins.length allNames == builtins.length (lib.unique allNames);
  validExposure = builtins.all (e: e.exposure == "public" || e.exposure == "vpn") entries;
  requiredPublic = builtins.elem "mail" publicNames && builtins.elem "ntfy" publicNames;
  requiredVpn = builtins.all (n: builtins.elem n vpnNames) [
    "git"
    "rss"
    "photos-api"
    "atuin"
  ];
in
{
  inherit
    entries
    allNames
    publicNames
    vpnNames
    blockyMapping
    ;

  assertValid =
    assert lib.assertMsg uniqueNames "Duplicate hostname in nix/lib/hostnames.nix";
    assert lib.assertMsg validExposure "Invalid hostname exposure tag";
    assert lib.assertMsg requiredPublic "mail and ntfy must be tagged public";
    assert lib.assertMsg requiredVpn "git, rss, photos-api, and atuin must be vpn";
    true;
}
