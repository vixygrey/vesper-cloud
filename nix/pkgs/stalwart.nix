{
  lib,
  stalwart_1,
}:
# Pin Stalwart to the 1.x stable release stream from nixos-26.11 (ADR-0020, review R5).
# The nixos-26.11 stalwart module expects a `webadmin` passthru, but stalwart_1.2.0
# ships `webui`; alias it so the HTTP listener webadmin.zip resolves.
stalwart_1.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    webadmin = old.passthru.webui;
  };
})
