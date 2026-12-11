use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

use anyhow::{Context, Result, bail};

use crate::secret::SecretString;

pub const DEFAULT_SSM_PREFIX: &str = "/vixygrey-server/secrets";
pub const DEFAULT_OUTPUT_DIR: &str = "/run/secrets";

/// Static UID/GID mapping mirroring `nix/hosts/server/users.nix` so secrets are owned
/// deterministically by the consuming service account across instance rebuilds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServiceOwner {
    pub user: &'static str,
    pub uid: u32,
    pub gid: u32,
}

pub const OWNER_ROOT: ServiceOwner = ServiceOwner {
    user: "root",
    uid: 0,
    gid: 0,
};
pub const OWNER_YOZAKURA: ServiceOwner = ServiceOwner {
    user: "yozakura",
    uid: 1000,
    gid: 1000,
};
pub const OWNER_STALWART: ServiceOwner = ServiceOwner {
    user: "stalwart",
    uid: 2001,
    gid: 2001,
};
pub const OWNER_SOFT_SERVE: ServiceOwner = ServiceOwner {
    user: "soft-serve",
    uid: 2002,
    gid: 2002,
};
pub const OWNER_NTFY: ServiceOwner = ServiceOwner {
    user: "ntfy-sh",
    uid: 2005,
    gid: 2005,
};
pub const OWNER_ENTE: ServiceOwner = ServiceOwner {
    user: "ente",
    uid: 2006,
    gid: 2006,
};
pub const OWNER_MINIFLUX: ServiceOwner = ServiceOwner {
    user: "miniflux",
    uid: 2008,
    gid: 2008,
};
pub const OWNER_ATUIN: ServiceOwner = ServiceOwner {
    user: "atuin",
    uid: 2009,
    gid: 2009,
};
pub const OWNER_BACKUP: ServiceOwner = ServiceOwner {
    user: "backup",
    uid: 2010,
    gid: 2010,
};

#[derive(Debug, Clone, Copy)]
pub struct SecretSpec {
    pub ssm_suffix: &'static str,
    pub file_name: &'static str,
    pub owner: ServiceOwner,
}

/// Complete allowlist of SSM parameters materialized under `/run/secrets` (NFR-SEC-008).
pub const SECRET_SPECS: &[SecretSpec] = &[
    SecretSpec {
        ssm_suffix: "wireguard/server_private_key",
        file_name: "wg-server-private-key",
        owner: OWNER_ROOT,
    },
    SecretSpec {
        ssm_suffix: "wireguard/peer_phone_pubkey",
        file_name: "wg-peer-phone-pubkey",
        owner: OWNER_ROOT,
    },
    SecretSpec {
        ssm_suffix: "wireguard/peer_desktop_pubkey",
        file_name: "wg-peer-desktop-pubkey",
        owner: OWNER_ROOT,
    },
    SecretSpec {
        ssm_suffix: "wireguard/peer_spare_pubkey",
        file_name: "wg-peer-spare-pubkey",
        owner: OWNER_ROOT,
    },
    SecretSpec {
        ssm_suffix: "ssh/host_ed25519_key",
        file_name: "ssh-host-ed25519-key",
        owner: OWNER_ROOT,
    },
    SecretSpec {
        ssm_suffix: "ssh/admin_authorized_keys",
        file_name: "ssh-admin-authorized-keys",
        owner: OWNER_YOZAKURA,
    },
    SecretSpec {
        ssm_suffix: "restic/password",
        file_name: "restic-password",
        owner: OWNER_BACKUP,
    },
    SecretSpec {
        ssm_suffix: "soft-serve/admin_ssh_pubkey",
        file_name: "soft-serve-admin-pubkey",
        owner: OWNER_SOFT_SERVE,
    },
    SecretSpec {
        ssm_suffix: "ntfy/server_token",
        file_name: "ntfy-server-token",
        owner: OWNER_ROOT,
    },
    SecretSpec {
        ssm_suffix: "stalwart/admin_password",
        file_name: "stalwart-admin-password",
        owner: OWNER_STALWART,
    },
    SecretSpec {
        ssm_suffix: "stalwart/ses_smtp_user",
        file_name: "stalwart-ses-smtp-user",
        owner: OWNER_STALWART,
    },
    SecretSpec {
        ssm_suffix: "stalwart/ses_smtp_password",
        file_name: "stalwart-ses-smtp-password",
        owner: OWNER_STALWART,
    },
    SecretSpec {
        ssm_suffix: "miniflux/admin_credentials",
        file_name: "miniflux-admin",
        owner: OWNER_MINIFLUX,
    },
    SecretSpec {
        ssm_suffix: "atuin/db_password",
        file_name: "atuin-db-password",
        owner: OWNER_ATUIN,
    },
    SecretSpec {
        ssm_suffix: "ente/db_password",
        file_name: "ente-db-password",
        owner: OWNER_ENTE,
    },
    SecretSpec {
        ssm_suffix: "ente/key_encryption",
        file_name: "ente-key-encryption",
        owner: OWNER_ENTE,
    },
    SecretSpec {
        ssm_suffix: "ente/key_hash",
        file_name: "ente-key-hash",
        owner: OWNER_ENTE,
    },
    SecretSpec {
        ssm_suffix: "ente/jwt_secret",
        file_name: "ente-jwt-secret",
        owner: OWNER_ENTE,
    },
    SecretSpec {
        ssm_suffix: "ente/smtp_password",
        file_name: "ente-smtp-password",
        owner: OWNER_ENTE,
    },
];

pub async fn run_secrets(prefix: &str, output_dir: &Path, skip_chown: bool) -> Result<()> {
    let config = aws_config::load_from_env().await;
    let client = aws_sdk_ssm::Client::new(&config);
    let params = fetch_ssm_parameters(&client, prefix).await?;
    let count = materialize_secrets(prefix, &params, output_dir, skip_chown)?;
    println!(
        "yozakura secrets: materialized {count} secret file(s) into {}",
        output_dir.display()
    );
    Ok(())
}

async fn fetch_ssm_parameters(
    client: &aws_sdk_ssm::Client,
    prefix: &str,
) -> Result<BTreeMap<String, SecretString>> {
    let mut map = BTreeMap::new();
    let mut next_token: Option<String> = None;

    loop {
        let mut req = client
            .get_parameters_by_path()
            .path(prefix)
            .recursive(true)
            .with_decryption(true);
        if let Some(tok) = next_token.take() {
            req = req.next_token(tok);
        }

        let resp = req
            .send()
            .await
            .with_context(|| format!("SSM GetParametersByPath failed for '{prefix}'"))?;

        for param in resp.parameters() {
            if let (Some(name), Some(val)) = (param.name(), param.value()) {
                map.insert(name.to_string(), SecretString::new(val));
            }
        }

        next_token = resp.next_token().map(ToOwned::to_owned);
        if next_token.is_none() {
            break;
        }
    }

    Ok(map)
}

/// Materializes individual secret files plus `/run/secrets/ntfy.env` atomically with mode `0400`.
pub fn materialize_secrets(
    prefix: &str,
    params: &BTreeMap<String, SecretString>,
    output_dir: &Path,
    skip_chown: bool,
) -> Result<usize> {
    fs::create_dir_all(output_dir)
        .with_context(|| format!("creating secret output dir '{}'", output_dir.display()))?;
    fs::set_permissions(output_dir, fs::Permissions::from_mode(0o750))
        .with_context(|| format!("chmod 0750 '{}'", output_dir.display()))?;

    let normalized_prefix = prefix.trim_end_matches('/');
    let mut written = 0usize;

    for spec in SECRET_SPECS {
        let full_key = format!("{normalized_prefix}/{}", spec.ssm_suffix);
        if let Some(val) = params.get(&full_key)
            && !val.is_empty()
        {
            write_secret_atomic(output_dir, spec.file_name, val, spec.owner, skip_chown)?;
            written += 1;
        }
    }

    if let Some(ntfy_env) = build_ntfy_env(normalized_prefix, params) {
        write_secret_atomic(output_dir, "ntfy.env", &ntfy_env, OWNER_NTFY, skip_chown)?;
        written += 1;
    }

    Ok(written)
}

/// Builds `/run/secrets/ntfy.env` for `services.ntfy-sh.environmentFile` so zero tokens or
/// password hashes ever enter `/nix/store` (ADR-0021, H2).
pub fn build_ntfy_env(
    prefix: &str,
    params: &BTreeMap<String, SecretString>,
) -> Option<SecretString> {
    let get = |suffix: &str| -> Option<&str> {
        params
            .get(&format!("{prefix}/{suffix}"))
            .map(SecretString::expose_secret)
            .filter(|v| !v.is_empty())
    };

    let admin_hash = get("ntfy/admin_password_hash");
    let server_hash = get("ntfy/server_password_hash");
    let server_token = get("ntfy/server_token");
    let desktop_token = get("ntfy/desktop_token");

    let mut lines = Vec::new();

    let mut users = Vec::new();
    if let Some(h) = admin_hash {
        users.push(format!("admin:{h}:admin"));
    }
    if let Some(h) = server_hash {
        users.push(format!("server:{h}:user"));
    }
    if desktop_token.is_some() {
        // Desktop user authenticates strictly via revocable write-only token (locked password hash).
        users.push("desktop:*:user".to_string());
    }
    if !users.is_empty() {
        lines.push(format!("NTFY_AUTH_USERS={}", users.join(",")));
    }

    let mut tokens = Vec::new();
    if let Some(t) = server_token {
        tokens.push(format!("server:{t}:yozakura-host"));
    }
    if let Some(t) = desktop_token {
        tokens.push(format!("desktop:{t}:desktop-agents-bisync"));
    }
    if !tokens.is_empty() {
        lines.push(format!("NTFY_AUTH_TOKENS={}", tokens.join(",")));
    }

    if lines.is_empty() {
        return None;
    }

    lines.push(
        "NTFY_AUTH_ACCESS=*:up*:write-only,server:alerts:write-only,server:digest:write-only,desktop:agents:write-only,desktop:alerts:write-only"
            .to_string(),
    );

    Some(SecretString::new(format!("{}\n", lines.join("\n"))))
}

fn write_secret_atomic(
    output_dir: &Path,
    file_name: &str,
    value: &SecretString,
    owner: ServiceOwner,
    skip_chown: bool,
) -> Result<()> {
    if file_name.contains('/') || file_name.contains("..") {
        bail!("refusing unsafe secret filename '{file_name}'");
    }

    let tmp_path = output_dir.join(format!(".{file_name}.tmp.{}", std::process::id()));
    let final_path = output_dir.join(file_name);

    {
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp_path)
            .with_context(|| format!("opening temp secret file '{}'", tmp_path.display()))?;
        f.write_all(value.expose_secret().as_bytes())
            .with_context(|| format!("writing temp secret file '{}'", tmp_path.display()))?;
        f.sync_all()
            .with_context(|| format!("fsync temp secret file '{}'", tmp_path.display()))?;
    }

    if !skip_chown {
        chown_file(&tmp_path, owner)?;
    }

    fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o400))
        .with_context(|| format!("chmod 0400 '{}'", tmp_path.display()))?;
    fs::rename(&tmp_path, &final_path).with_context(|| {
        format!(
            "atomically moving '{}' -> '{}'",
            tmp_path.display(),
            final_path.display()
        )
    })?;

    Ok(())
}

fn chown_file(path: &Path, owner: ServiceOwner) -> Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let c_path = CString::new(path.as_os_str().as_bytes())
        .with_context(|| format!("invalid path bytes for '{}'", path.display()))?;
    let (uid, gid) = resolve_uid_gid(owner);
    // SAFETY: `c_path` is a valid NUL-terminated path and `chown` operates atomically on it.
    let rc = unsafe { libc::chown(c_path.as_ptr(), uid, gid) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        bail!(
            "chown({}:{}, '{}') failed: {err}",
            owner.user,
            owner.uid,
            path.display()
        );
    }
    Ok(())
}

fn resolve_uid_gid(owner: ServiceOwner) -> (libc::uid_t, libc::gid_t) {
    use std::ffi::CString;
    if let Ok(c_user) = CString::new(owner.user) {
        // SAFETY: `getpwnam` returns a static pointer or null; copied immediately without holding across calls.
        let pw = unsafe { libc::getpwnam(c_user.as_ptr()) };
        if !pw.is_null() {
            // SAFETY: null-checked above.
            let (uid, gid) = unsafe { ((*pw).pw_uid, (*pw).pw_gid) };
            return (uid, gid);
        }
    }
    (owner.uid as libc::uid_t, owner.gid as libc::gid_t)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn materializes_0400_secrets_and_ntfy_env_without_leaking_values() {
        let dir = tempdir().expect("tempdir");
        let mut params = BTreeMap::new();
        params.insert(
            "/vixygrey-server/secrets/wireguard/server_private_key".into(),
            SecretString::new("wg-priv-placeholder"),
        );
        params.insert(
            "/vixygrey-server/secrets/ssh/admin_authorized_keys".into(),
            SecretString::new("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholder admin@example.com"),
        );
        params.insert(
            "/vixygrey-server/secrets/ntfy/admin_password_hash".into(),
            SecretString::new("$2a$10$placeholderadminhash"),
        );
        params.insert(
            "/vixygrey-server/secrets/ntfy/server_password_hash".into(),
            SecretString::new("$2a$10$placeholderserverhash"),
        );
        params.insert(
            "/vixygrey-server/secrets/ntfy/server_token".into(),
            SecretString::new("tk_server_placeholder"),
        );
        params.insert(
            "/vixygrey-server/secrets/ntfy/desktop_token".into(),
            SecretString::new("tk_desktop_placeholder"),
        );
        // Unrelated or CI-deploy parameter outside allowlist must be ignored
        params.insert(
            "/vixygrey-server/deploy/system-path".into(),
            SecretString::new("/nix/store/00000000000000000000000000000000-nixos-system-yozakura"),
        );

        let count = materialize_secrets(DEFAULT_SSM_PREFIX, &params, dir.path(), true)
            .expect("materialize");
        assert_eq!(count, 4); // wg-server-private-key, ssh-admin-authorized-keys, ntfy-server-token, ntfy.env

        let wg_meta = fs::metadata(dir.path().join("wg-server-private-key")).expect("wg meta");
        assert_eq!(wg_meta.permissions().mode() & 0o777, 0o400);

        let ntfy_env = fs::read_to_string(dir.path().join("ntfy.env")).expect("ntfy.env");
        assert!(ntfy_env.contains("NTFY_AUTH_USERS=admin:$2a$10$placeholderadminhash:admin"));
        assert!(ntfy_env.contains("server:tk_server_placeholder:yozakura-host"));
        assert!(ntfy_env.contains("desktop:tk_desktop_placeholder:desktop-agents-bisync"));
        assert!(ntfy_env.contains("desktop:agents:write-only,desktop:alerts:write-only"));
        assert!(ntfy_env.contains("*:up*:write-only"));

        // Deploy parameter must never be materialized into /run/secrets
        assert!(!dir.path().join("system-path").exists());
    }
}
