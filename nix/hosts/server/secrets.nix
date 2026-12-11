{ pkgs, ... }:
{
  # Mount /run/secrets on tmpfs so runtime secrets never touch disk or /nix/store (NFR-SEC-008).
  fileSystems."/run/secrets" = {
    device = "tmpfs";
    fsType = "tmpfs";
    options = [
      "nosuid"
      "nodev"
      "noexec"
      "mode=0750"
      "size=16M"
    ];
  };

  # Fetches /vixygrey-server/secrets/* (isolated from CI-writable /vixygrey-server/deploy/*)
  # and atomically materializes each secret to /run/secrets/<name> with mode 0400 and pinned UID ownership.
  # Phase 0.5 uses awscli2 + jq; replaced by `yozakura secrets` in T3.5.4 (#60).
  systemd.services.selfhost-secrets = {
    description = "Materialize SSM /vixygrey-server/secrets/* parameters onto tmpfs /run/secrets";
    wantedBy = [ "multi-user.target" ];
    after = [
      "network-online.target"
      "run-secrets.mount"
    ];
    wants = [ "network-online.target" ];
    requires = [ "run-secrets.mount" ];

    path = with pkgs; [
      awscli2
      jq
      coreutils
    ];

    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      UMask = "0077";
    };

    script = ''
      set -euo pipefail
      umask 077

      PREFIX="/vixygrey-server/secrets"
      DEST="/run/secrets"

      write_secret() {
        local name="$1"
        local owner="$2"
        local value="$3"
        local tmp
        tmp="$(mktemp "$DEST/.''${name}.XXXXXX")"
        printf '%s' "$value" > "$tmp"
        chown "$owner:$owner" "$tmp"
        chmod 0400 "$tmp"
        mv -f "$tmp" "$DEST/$name"
      }

      PARAMS_JSON="$(aws ssm get-parameters-by-path \
        --path "$PREFIX" \
        --recursive \
        --with-decryption \
        --output json)"

      get_param() {
        printf '%s' "$PARAMS_JSON" | jq -r --arg n "$1" '.Parameters[] | select(.Name == $n) | .Value' | head -n 1
      }

      map_secret() {
        local ssm_path="$1"
        local file_name="$2"
        local owner="$3"
        local val
        val="$(get_param "$ssm_path")"
        if [[ -n "$val" ]]; then
          write_secret "$file_name" "$owner" "$val"
        fi
      }

      map_secret "$PREFIX/wireguard/server_private_key" "wg-server-private-key" "root"
      map_secret "$PREFIX/wireguard/peer_phone_pubkey" "wg-peer-phone-pubkey" "root"
      map_secret "$PREFIX/wireguard/peer_desktop_pubkey" "wg-peer-desktop-pubkey" "root"
      map_secret "$PREFIX/wireguard/peer_spare_pubkey" "wg-peer-spare-pubkey" "root"
      map_secret "$PREFIX/ssh/host_ed25519_key" "ssh-host-ed25519-key" "root"
      map_secret "$PREFIX/ssh/admin_authorized_keys" "ssh-admin-authorized-keys" "yozakura"
      map_secret "$PREFIX/restic/password" "restic-password" "backup"
      map_secret "$PREFIX/soft-serve/admin_ssh_pubkey" "soft-serve-admin-pubkey" "soft-serve"
      map_secret "$PREFIX/miniflux/admin_credentials" "miniflux-admin" "miniflux"
      map_secret "$PREFIX/ntfy/server_token" "ntfy-server-token" "root"

      # Assemble /run/secrets/ntfy.env for services.ntfy-sh.environmentFile (zero tokens in /nix/store).
      ADMIN_HASH="$(get_param "$PREFIX/ntfy/admin_password_hash")"
      SERVER_HASH="$(get_param "$PREFIX/ntfy/server_password_hash")"
      DESKTOP_HASH="$(get_param "$PREFIX/ntfy/desktop_password_hash")"
      SERVER_TOKEN="$(get_param "$PREFIX/ntfy/server_token")"
      DESKTOP_TOKEN="$(get_param "$PREFIX/ntfy/desktop_token")"

      if [[ -n "$ADMIN_HASH" && -n "$SERVER_HASH" && -n "$DESKTOP_HASH" && -n "$SERVER_TOKEN" && -n "$DESKTOP_TOKEN" ]]; then
        NTFY_ENV=$(printf 'NTFY_AUTH_USERS=admin:%s:admin,server:%s:user,desktop:%s:user\nNTFY_AUTH_ACCESS=*:up*:write-only,server:alerts:wo,server:digest:wo,desktop:agents:wo,desktop:alerts:wo\nNTFY_AUTH_TOKENS=server:%s:host-alerts,desktop:%s:desktop\n' \
          "$ADMIN_HASH" "$SERVER_HASH" "$DESKTOP_HASH" "$SERVER_TOKEN" "$DESKTOP_TOKEN")
        write_secret "ntfy.env" "ntfy-sh" "$NTFY_ENV"
      fi
    '';
  };
}
