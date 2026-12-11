{ lib }:
let
  loopback = {
    stalwartHttp = 8080;
    miniflux = 8081;
    enteMuseum = 8082;
    atuin = 8888;
    ntfy = 2586;
    softServeHttp = 23232;
  };

  vpn = {
    softServeSsh = 22;
    blocky = 53;
    sshd = 2222;
  };

  public = {
    smtp = 25;
    https = 443;
    smtps = 465;
    submission = 587;
    imaps = 993;
    wireguard = 51820;
  };

  hasUniqueValues =
    attrs:
    let
      vals = lib.attrValues attrs;
    in
    builtins.length vals == builtins.length (lib.unique vals);

  uniqueLoopback = hasUniqueValues loopback;
  uniqueVpn = hasUniqueValues vpn;
  uniquePublic = hasUniqueValues public;
  noStalwartMinifluxCollision = loopback.stalwartHttp != loopback.miniflux;
in
{
  inherit loopback vpn public;

  # Evaluated by `nix flake check` to prevent port collisions such as Stalwart (:8080) vs Miniflux (:8081).
  assertValid =
    assert lib.assertMsg uniqueLoopback "Duplicate loopback port in nix/lib/ports.nix";
    assert lib.assertMsg uniqueVpn "Duplicate VPN port in nix/lib/ports.nix";
    assert lib.assertMsg uniquePublic "Duplicate public port in nix/lib/ports.nix";
    assert lib.assertMsg noStalwartMinifluxCollision "Stalwart and Miniflux share a port";
    true;
}
