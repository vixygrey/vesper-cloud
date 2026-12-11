{
  inputs,
  lib,
  pkgs,
  ...
}:
let
  paletteData = builtins.fromJSON (builtins.readFile "${inputs.linux-setup}/theme/palette.json");
  c = paletteData.colors;

  mkErrorPage =
    {
      code,
      title,
      message,
    }:
    ''
      <!doctype html>
      <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${code} · ${title} · vesperine</title>
        <style>
          :root {
            color-scheme: dark;
            --bg: ${c.bg};
            --panel: ${c.panel};
            --fg: ${c.fg};
            --rose: ${c.rose};
            --lilac: ${c.lilac};
            --comment: ${c.comment};
          }
          * { box-sizing: border-box; }
          body {
            margin: 0;
            min-height: 100vh;
            display: grid;
            place-items: center;
            background: var(--bg);
            color: var(--fg);
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            padding: 1.5rem;
          }
          main {
            max-width: 34rem;
            width: 100%;
            background: var(--panel);
            border: 1px solid var(--comment);
            border-radius: 12px;
            padding: 2rem;
          }
          h1 {
            margin: 0 0 0.75rem;
            color: var(--rose);
            font-size: 1.5rem;
          }
          p {
            margin: 0 0 0.75rem;
            line-height: 1.6;
          }
          footer {
            margin-top: 1.25rem;
            color: var(--comment);
            font-size: 0.85rem;
          }
        </style>
      </head>
      <body>
        <main>
          <h1>🌙 ${code} · ${title}</h1>
          <p>${message}</p>
          <footer>vesperine</footer>
        </main>
      </body>
      </html>
    '';

  errorPagesDir = pkgs.runCommand "vesperine-error-pages" { } ''
    mkdir -p "$out"
    cat > "$out/403.html" <<'EOF'
    ${mkErrorPage {
      code = "403";
      title = "Forbidden";
      message = "Access to this endpoint is restricted.";
    }}
    EOF
    cat > "$out/404.html" <<'EOF'
    ${mkErrorPage {
      code = "404";
      title = "Not Found";
      message = "The requested resource is unavailable.";
    }}
    EOF
    cat > "$out/502.html" <<'EOF'
    ${mkErrorPage {
      code = "502";
      title = "Upstream Unavailable";
      message = "The upstream service is restarting or unreachable. Retry shortly.";
    }}
    EOF
    cat > "$out/maintenance.html" <<'EOF'
    ${mkErrorPage {
      code = "503";
      title = "Maintenance";
      message = "vesperine is applying a scheduled switch. Service will resume shortly.";
    }}
    EOF
  '';

  minifluxCss = pkgs.writeText "vesperine-miniflux.css" ''
    :root {
      --body-background-color: ${c.bg};
      --body-color: ${c.fg};
      --header-link-color: ${c.rose};
      --header-link-hover-color: ${c.blush};
      --link-color: ${c.lilac};
      --link-focus-color: ${c.rose};
      --link-hover-color: ${c.blush};
      --link-visited-color: ${c.comment};
      --title-color: ${c.rose};
      --item-background-color: ${c.panel};
      --item-border-color: ${c.comment};
      --item-title-link-font-weight: 600;
      --entry-header-border-color: ${c.comment};
      --button-primary-background: ${c.rose};
      --button-primary-color: ${c.bg};
      --button-primary-border-color: ${c.rose};
      --alert-color: ${c.fg};
      --alert-background-color: ${c.panel};
      --alert-border-color: ${c.lilac};
      --alert-error-background-color: ${c.panel};
      --alert-error-border-color: ${c.red};
      --alert-success-background-color: ${c.panel};
      --alert-success-border-color: ${c.mint};
    }
  '';
in
{
  options.vesperine.theme = {
    palette = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      readOnly = true;
      default = c;
      description = "Dracula-Sakura palette loaded directly from pinned linux-setup theme/palette.json.";
    };

    errorPagesDir = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      default = errorPagesDir;
      description = "Static Dracula-Sakura HTML error pages (403, 404, 502, maintenance) with zero external assets.";
    };

    minifluxCss = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      default = minifluxCss;
      description = "Dracula-Sakura custom stylesheet generated from theme/palette.json for Miniflux.";
    };
  };
}
