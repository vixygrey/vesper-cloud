use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use anyhow::{Context, Result};
use aws_sdk_ssm::Client as SsmClient;

use crate::facts::{HostFacts, discover_host_facts, parse_env_map};
use crate::secret::SecretString;
use crate::template::{render_strict, write_atomic};

pub const DEFAULT_SSM_PREFIX: &str = "/vixygrey-server";

struct TemplateSpec<'a> {
    src_rel: &'a str,
    dest_rel: &'a str,
    mode: u32,
    allowlist: &'a [&'a str],
}

fn stalwart_region_enum(region: &str) -> &'static str {
    match region {
        "us-west-2" => "UsWest2",
        "us-west-1" => "UsWest1",
        "us-east-1" => "UsEast1",
        "us-east-2" => "UsEast2",
        _ => "UsWest2",
    }
}

/// Fetches all SSM parameters under `prefix` recursively with decryption and pagination.
pub async fn fetch_ssm_parameters(prefix: &str) -> Result<BTreeMap<String, SecretString>> {
    let sdk_config = aws_config::load_from_env().await;
    let ssm = SsmClient::new(&sdk_config);

    let mut params = BTreeMap::new();
    let mut next_token: Option<String> = None;

    loop {
        let mut req = ssm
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
            .with_context(|| format!("GetParametersByPath '{prefix}' failed"))?;

        for p in resp.parameters() {
            if let (Some(name), Some(value)) = (p.name(), p.value()) {
                params.insert(name.to_string(), SecretString::new(value));
            }
        }

        match resp.next_token() {
            Some(tok) if !tok.is_empty() => next_token = Some(tok.to_string()),
            _ => break,
        }
    }

    Ok(params)
}

fn ssm_or_empty(
    params: &BTreeMap<String, SecretString>,
    prefix: &str,
    suffix: &str,
) -> SecretString {
    params
        .get(&format!("{prefix}/{suffix}"))
        .cloned()
        .unwrap_or_else(|| SecretString::new(""))
}

/// Renders `/etc/vixygrey-server/host.env`, `0600` secret env files, and all present host templates
/// using strict per-template variable allowlists (`FR-HOST-001`, `ADR-0018` C3).
pub fn render_all(
    bundle_dir: &Path,
    sys_root: &Path,
    ssm_prefix: &str,
    facts: &HostFacts,
    ssm_params: &BTreeMap<String, SecretString>,
) -> Result<()> {
    let etc_dir = sys_root.join("etc/vixygrey-server");
    let cfg_dir = etc_dir.join("config");
    let secrets_dir = etc_dir.join("secrets");
    fs::create_dir_all(&cfg_dir)?;
    fs::create_dir_all(&secrets_dir)?;

    // Build non-secret host.env from SSM /config/host-env + discovered host facts
    let base_host_env = ssm_or_empty(ssm_params, ssm_prefix, "config/host-env");
    let mut env_map = parse_env_map(base_host_env.expose_secret());
    env_map.insert("AWS_REGION".to_string(), facts.aws_region.clone());
    env_map.insert("PRIVATE_IP".to_string(), facts.private_ip.clone());
    env_map.insert("UPLINK_IFACE".to_string(), facts.uplink_iface.clone());
    if let Some(dev) = &facts.srv_device {
        env_map.insert("SRV_DEVICE".to_string(), dev.clone());
    }

    let mut host_env_text = String::new();
    for (k, v) in &env_map {
        host_env_text.push_str(&format!("{k}={v}\n"));
    }
    write_atomic(&etc_dir.join("host.env"), host_env_text.as_bytes(), 0o644)?;

    // Build unified strict variable context (wrapping all values in SecretString)
    let mut vars: BTreeMap<String, SecretString> = BTreeMap::new();
    for (k, v) in &env_map {
        vars.insert(k.clone(), SecretString::new(v.clone()));
    }

    let domain = env_map.get("DOMAIN_NAME").cloned().unwrap_or_default();
    let aws_region = env_map
        .get("AWS_REGION")
        .cloned()
        .unwrap_or_else(|| facts.aws_region.clone());

    // Canonical Blocky split-horizon mapping from SERVICE_HOSTNAMES
    let mut blocky_mappings = String::new();
    if let Some(hostnames) = env_map.get("SERVICE_HOSTNAMES") {
        for label in hostnames
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            blocky_mappings.push_str(&format!("      {label}.{domain}: 10.8.0.1\n"));
        }
    }
    vars.insert(
        "BLOCKY_CUSTOM_DNS_MAPPINGS".to_string(),
        SecretString::new(blocky_mappings),
    );

    // Map SSM SecureStrings into named template variables
    let ssm_bindings: &[(&str, &str)] = &[
        ("WG_SERVER_PRIVATE_KEY", "wireguard/server_private_key"),
        ("WG_PEER_PHONE_PUBKEY", "wireguard/peer_phone_pubkey"),
        ("WG_PEER_DESKTOP_PUBKEY", "wireguard/peer_desktop_pubkey"),
        ("WG_PEER_SPARE_PUBKEY", "wireguard/peer_spare_pubkey"),
        ("RESTIC_PASSWORD", "restic/password"),
        ("FORGEJO_SECRET_KEY", "forgejo/secret_key"),
        ("FORGEJO_INTERNAL_TOKEN", "forgejo/internal_token"),
        ("FORGEJO_SMTP_PASSWORD", "forgejo/smtp_password"),
        ("NTFY_ADMIN_PASSWORD_HASH", "ntfy/admin_password_hash"),
        ("NTFY_SERVER_PASSWORD_HASH", "ntfy/server_password_hash"),
        ("NTFY_SERVER_TOKEN", "ntfy/server_token"),
        ("STALWART_ADMIN_PASSWORD", "stalwart/admin_password"),
        ("STALWART_API_KEY", "stalwart/api_key"),
        ("SES_SMTP_USER", "stalwart/ses_smtp_user"),
        ("SES_SMTP_PASSWORD", "stalwart/ses_smtp_password"),
        ("STALWART_S3_ACCESS_KEY", "stalwart/s3_access_key"),
        ("STALWART_S3_SECRET_KEY", "stalwart/s3_secret_key"),
        ("STALWART_ACME_ACCESS_KEY", "stalwart/acme_access_key"),
        ("STALWART_ACME_SECRET_KEY", "stalwart/acme_secret_key"),
        ("SFTPGO_ADMIN_PASSWORD", "sftpgo/admin_password"),
        ("SFTPGO_SMTP_PASSWORD", "sftpgo/smtp_password"),
        ("FRESHRSS_ADMIN_PASSWORD", "freshrss/admin_password"),
        ("LINKDING_SUPERUSER_PASSWORD", "linkding/superuser_password"),
        (
            "SYNCTHING_GUI_PASSWORD_BCRYPT",
            "syncthing/gui_password_bcrypt",
        ),
        ("ENTE_DB_PASSWORD", "ente/db_password"),
        ("ENTE_KEY_ENCRYPTION", "ente/key_encryption"),
        ("ENTE_KEY_HASH", "ente/key_hash"),
        ("ENTE_JWT_SECRET", "ente/jwt_secret"),
        ("ENTE_SMTP_PASSWORD", "ente/smtp_password"),
    ];

    for (var_name, ssm_suffix) in ssm_bindings {
        vars.insert(
            (*var_name).to_string(),
            ssm_or_empty(ssm_params, ssm_prefix, ssm_suffix),
        );
    }

    // Stalwart S3 region enum and IMDSv2 vs fallback credential JSON
    vars.insert(
        "STALWART_S3_REGION_ENUM".to_string(),
        SecretString::new(stalwart_region_enum(&aws_region)),
    );
    let has_stalwart_s3_keys =
        !vars["STALWART_S3_ACCESS_KEY"].is_empty() && !vars["STALWART_S3_SECRET_KEY"].is_empty();
    let (ak_json, sk_json) = if has_stalwart_s3_keys {
        (
            r#"{"@type":"EnvironmentVariable","variableName":"STALWART_S3_ACCESS_KEY"}"#,
            r#"{"@type":"EnvironmentVariable","variableName":"STALWART_S3_SECRET_KEY"}"#,
        )
    } else {
        (r#"{"@type":"None"}"#, r#"{"@type":"None"}"#)
    };
    vars.insert(
        "STALWART_S3_ACCESS_KEY_JSON".to_string(),
        SecretString::new(ak_json),
    );
    vars.insert(
        "STALWART_S3_SECRET_KEY_JSON".to_string(),
        SecretString::new(sk_json),
    );

    // Write 0600 secret files
    if !vars["RESTIC_PASSWORD"].is_empty() {
        write_atomic(
            &secrets_dir.join("restic.password"),
            vars["RESTIC_PASSWORD"].expose_secret().as_bytes(),
            0o600,
        )?;
    }

    if !vars["FORGEJO_SECRET_KEY"].is_empty() {
        let body = format!(
            "FORGEJO__security__SECRET_KEY={}\nFORGEJO__security__INTERNAL_TOKEN={}\nFORGEJO__mailer__PASSWD={}\n",
            vars["FORGEJO_SECRET_KEY"].expose_secret(),
            vars["FORGEJO_INTERNAL_TOKEN"].expose_secret(),
            vars["FORGEJO_SMTP_PASSWORD"].expose_secret(),
        );
        write_atomic(&secrets_dir.join("forgejo.env"), body.as_bytes(), 0o600)?;
    }

    if !vars["NTFY_SERVER_TOKEN"].is_empty() {
        let body = format!("NTFY_TOKEN={}\n", vars["NTFY_SERVER_TOKEN"].expose_secret());
        write_atomic(&secrets_dir.join("ntfy-alert.env"), body.as_bytes(), 0o600)?;
    }

    if !vars["STALWART_API_KEY"].is_empty() || !vars["SES_SMTP_USER"].is_empty() {
        let body = format!(
            "STALWART_PUBLIC_URL=https://mail.{domain}\nSTALWART_API_KEY={}\nSES_SMTP_USER={}\nSES_SMTP_PASSWORD={}\nSTALWART_S3_ACCESS_KEY={}\nSTALWART_S3_SECRET_KEY={}\nSTALWART_ACME_ACCESS_KEY={}\nSTALWART_ACME_SECRET_KEY={}\n",
            vars["STALWART_API_KEY"].expose_secret(),
            vars["SES_SMTP_USER"].expose_secret(),
            vars["SES_SMTP_PASSWORD"].expose_secret(),
            vars["STALWART_S3_ACCESS_KEY"].expose_secret(),
            vars["STALWART_S3_SECRET_KEY"].expose_secret(),
            vars["STALWART_ACME_ACCESS_KEY"].expose_secret(),
            vars["STALWART_ACME_SECRET_KEY"].expose_secret(),
        );
        write_atomic(&secrets_dir.join("stalwart.env"), body.as_bytes(), 0o600)?;
    }

    if !vars["SFTPGO_ADMIN_PASSWORD"].is_empty() {
        let body = format!(
            "AWS_REGION={aws_region}\nSFTPGO_DEFAULT_ADMIN_PASSWORD={}\nSFTPGO_SMTP__PASSWORD={}\n",
            vars["SFTPGO_ADMIN_PASSWORD"].expose_secret(),
            vars["SFTPGO_SMTP_PASSWORD"].expose_secret(),
        );
        write_atomic(&secrets_dir.join("sftpgo.env"), body.as_bytes(), 0o600)?;
    }
    if !vars["FRESHRSS_ADMIN_PASSWORD"].is_empty() {
        let pw = vars["FRESHRSS_ADMIN_PASSWORD"].expose_secret();
        let body = format!(
            "FRESHRSS_INSTALL=--api_enabled --base_url https://rss.{domain} --db-type sqlite --default_user admin\n\
             FRESHRSS_USER=--user admin --password {pw} --api_password {pw}\n"
        );
        write_atomic(&secrets_dir.join("freshrss.env"), body.as_bytes(), 0o600)?;
    }

    if !vars["LINKDING_SUPERUSER_PASSWORD"].is_empty() {
        let body = format!(
            "LD_SUPERUSER_NAME=admin\nLD_SUPERUSER_PASSWORD={}\n",
            vars["LINKDING_SUPERUSER_PASSWORD"].expose_secret(),
        );
        write_atomic(&secrets_dir.join("linkding.env"), body.as_bytes(), 0o600)?;
    }
    if !vars["ENTE_DB_PASSWORD"].is_empty() {
        let body = format!(
            "POSTGRES_PASSWORD={}\n",
            vars["ENTE_DB_PASSWORD"].expose_secret()
        );
        write_atomic(&secrets_dir.join("postgres.env"), body.as_bytes(), 0o600)?;
    }

    // Strict allowlisted template rendering for every bundle template that exists
    let templates: &[TemplateSpec<'_>] = &[
        TemplateSpec {
            src_rel: "config/blocky/config.yml.tmpl",
            dest_rel: "etc/vixygrey-server/config/blocky/config.yml",
            mode: 0o644,
            allowlist: &["DOMAIN_NAME", "BLOCKY_CUSTOM_DNS_MAPPINGS"],
        },
        TemplateSpec {
            src_rel: "config/caddy/Caddyfile.tmpl",
            dest_rel: "etc/vixygrey-server/config/caddy/Caddyfile",
            mode: 0o644,
            allowlist: &["DOMAIN_NAME"],
        },
        TemplateSpec {
            src_rel: "config/forgejo/app.ini.tmpl",
            dest_rel: "etc/vixygrey-server/config/forgejo/app.ini",
            mode: 0o644,
            allowlist: &["DOMAIN_NAME"],
        },
        TemplateSpec {
            src_rel: "config/ntfy/server.yml.tmpl",
            dest_rel: "etc/vixygrey-server/secrets/ntfy-server.yml",
            mode: 0o600,
            allowlist: &[
                "DOMAIN_NAME",
                "NTFY_ADMIN_PASSWORD_HASH",
                "NTFY_SERVER_PASSWORD_HASH",
                "NTFY_SERVER_TOKEN",
            ],
        },
        TemplateSpec {
            src_rel: "config/stalwart/plan.ndjson.tmpl",
            dest_rel: "etc/vixygrey-server/secrets/stalwart-plan.ndjson",
            mode: 0o600,
            allowlist: &[
                "DOMAIN_NAME",
                "AWS_REGION",
                "SES_REGION",
                "HOSTED_ZONE_ID",
                "BUCKET_PREFIX",
                "STALWART_ACME_ACCESS_KEY",
                "STALWART_S3_REGION_ENUM",
                "STALWART_S3_ACCESS_KEY_JSON",
                "STALWART_S3_SECRET_KEY_JSON",
                "SES_SMTP_USER",
                "FORGEJO_SMTP_PASSWORD",
                "SFTPGO_SMTP_PASSWORD",
                "ENTE_SMTP_PASSWORD",
            ],
        },
        TemplateSpec {
            src_rel: "config/sftpgo/sftpgo.json.tmpl",
            dest_rel: "etc/vixygrey-server/config/sftpgo/sftpgo.json",
            mode: 0o644,
            allowlist: &["DOMAIN_NAME", "BUCKET_PREFIX", "AWS_REGION"],
        },
        TemplateSpec {
            src_rel: "config/rustic/vixygrey-server.toml.tmpl",
            dest_rel: "etc/rustic/vixygrey-server.toml",
            mode: 0o644,
            allowlist: &["BUCKET_PREFIX", "AWS_REGION"],
        },
        TemplateSpec {
            src_rel: "config/syncthing/config.xml.tmpl",
            dest_rel: "etc/vixygrey-server/secrets/syncthing-config.xml",
            mode: 0o600,
            allowlist: &["SYNCTHING_GUI_PASSWORD_BCRYPT"],
        },
        TemplateSpec {
            src_rel: "config/ente/museum.yaml.tmpl",
            dest_rel: "etc/vixygrey-server/secrets/museum.yaml",
            mode: 0o600,
            allowlist: &[
                "DOMAIN_NAME",
                "BUCKET_PREFIX",
                "AWS_REGION",
                "ENTE_DB_PASSWORD",
                "ENTE_KEY_ENCRYPTION",
                "ENTE_KEY_HASH",
                "ENTE_JWT_SECRET",
                "ENTE_SMTP_PASSWORD",
            ],
        },
        TemplateSpec {
            src_rel: "nftables/selfhost.nft.tmpl",
            dest_rel: "etc/nftables.d/vixygrey-server.nft",
            mode: 0o640,
            allowlist: &["UPLINK_IFACE"],
        },
    ];

    for spec in templates {
        let src = bundle_dir.join(spec.src_rel);
        if !src.exists() {
            continue;
        }
        let raw = fs::read_to_string(&src)
            .with_context(|| format!("reading template '{}'", src.display()))?;
        let rendered = render_strict(spec.src_rel, &raw, spec.allowlist, &vars)?;
        write_atomic(
            &sys_root.join(spec.dest_rel),
            rendered.as_bytes(),
            spec.mode,
        )?;
    }

    // WireGuard wg0.conf (only when keys have been seeded in SSM)
    let wg_src = bundle_dir.join("wireguard/wg0.conf.tmpl");
    if wg_src.exists()
        && !vars["WG_SERVER_PRIVATE_KEY"].is_empty()
        && !vars["WG_PEER_PHONE_PUBKEY"].is_empty()
    {
        let raw = fs::read_to_string(&wg_src)?;
        let rendered = render_strict(
            "wireguard/wg0.conf.tmpl",
            &raw,
            &[
                "WG_SERVER_PRIVATE_KEY",
                "WG_PEER_PHONE_PUBKEY",
                "WG_PEER_DESKTOP_PUBKEY",
                "WG_PEER_SPARE_PUBKEY",
            ],
            &vars,
        )?;
        write_atomic(
            &sys_root.join("etc/wireguard/wg0.conf"),
            rendered.as_bytes(),
            0o600,
        )?;
    }

    // Forgejo private-IP publish drop-in
    if bundle_dir.join("quadlets/forgejo.container").exists() {
        let dropin = format!(
            "[Container]\nPublishPort={}:22:2222/tcp\n",
            facts.private_ip
        );
        write_atomic(
            &sys_root.join("etc/containers/systemd/forgejo.container.d/10-publish.conf"),
            dropin.as_bytes(),
            0o644,
        )?;
    }

    // Persisted SSH Ed25519 host key if seeded
    let ssh_host_key = ssm_or_empty(ssm_params, ssm_prefix, "ssh/host_ed25519_key");
    if !ssh_host_key.is_empty() {
        write_atomic(
            &sys_root.join("etc/ssh/ssh_host_ed25519_key"),
            ssh_host_key.expose_secret().as_bytes(),
            0o600,
        )?;
    }

    Ok(())
}

pub async fn run_secrets_render(
    bundle_dir: &Path,
    sys_root: &Path,
    ssm_prefix: &str,
) -> Result<()> {
    let ssm_params = fetch_ssm_parameters(ssm_prefix).await?;
    let host_env_path = sys_root.join("etc/vixygrey-server/host.env");
    let facts = discover_host_facts(Some(&host_env_path)).await?;
    render_all(bundle_dir, sys_root, ssm_prefix, &facts, &ssm_params)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt;
    use tempfile::tempdir;

    #[test]
    fn renders_real_repo_host_templates_strictly() {
        let repo_host = Path::new(env!("CARGO_MANIFEST_DIR")).join("../host");
        if !repo_host.exists() {
            return;
        }
        let sys_root = tempdir().expect("tempdir");
        let facts = HostFacts {
            aws_region: "us-west-2".to_string(),
            private_ip: "10.42.0.10".to_string(),
            uplink_iface: "ens5".to_string(),
            srv_volume_id: Some("vol-0123456789abcdef0".to_string()),
            srv_device: Some(
                "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0123456789abcdef0".to_string(),
            ),
            hosted_zone_id: Some("Z00000000000000000000".to_string()),
        };

        let mut ssm = BTreeMap::new();
        ssm.insert(
            "/vixygrey-server/config/host-env".to_string(),
            SecretString::new(
                "DOMAIN_NAME=example.com\nBUCKET_PREFIX=vg-000000\nAWS_REGION=us-west-2\nSES_REGION=us-west-2\nHOSTED_ZONE_ID=Z00000000000000000000\nSERVICE_HOSTNAMES=mail,git,files,photos,photos-api,albums,ntfy,rss,links,autoconfig\nSRV_VOLUME_ID=vol-0123456789abcdef0\n",
            ),
        );
        for (suffix, val) in [
            ("wireguard/server_private_key", "wg-server-priv-example"),
            ("wireguard/peer_phone_pubkey", "wg-phone-pub-example"),
            ("wireguard/peer_desktop_pubkey", "wg-desktop-pub-example"),
            ("wireguard/peer_spare_pubkey", "wg-spare-pub-example"),
            ("restic/password", "restic-example-pass"),
            ("forgejo/secret_key", "fj-secret-key"),
            ("forgejo/internal_token", "fj-internal-token"),
            ("forgejo/smtp_password", "fj-smtp-pass"),
            (
                "ntfy/admin_password_hash",
                "$2y$10$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            ),
            (
                "ntfy/server_password_hash",
                "$2y$10$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            ),
            ("ntfy/server_token", "tk_exampletoken00000000000000"),
            ("stalwart/api_key", "st-api-key"),
            ("stalwart/ses_smtp_user", "example-ses-smtp-user"),
            ("stalwart/ses_smtp_password", "ses-smtp-pass"),
            ("stalwart/acme_access_key", "example-acme-access-key"),
            ("sftpgo/admin_password", "sftpgo-admin"),
            ("sftpgo/smtp_password", "sftpgo-smtp"),
            ("freshrss/admin_password", "freshrss-admin"),
            ("linkding/superuser_password", "linkding-admin"),
            (
                "syncthing/gui_password_bcrypt",
                "$2a$10$ccccccccccccccccccccccccccccccccccccccccccccccccccccc",
            ),
            ("ente/smtp_password", "ente-smtp"),
        ] {
            ssm.insert(format!("/vixygrey-server/{suffix}"), SecretString::new(val));
        }

        render_all(
            &repo_host,
            sys_root.path(),
            "/vixygrey-server",
            &facts,
            &ssm,
        )
        .expect("render_all against live host/ templates must succeed");

        // Verify strict permissions on secret outputs
        let ntfy_cfg = sys_root
            .path()
            .join("etc/vixygrey-server/secrets/ntfy-server.yml");
        assert_eq!(fs::metadata(&ntfy_cfg).expect("meta").mode() & 0o777, 0o600);
        let ntfy_body = fs::read_to_string(&ntfy_cfg).expect("read");
        assert!(ntfy_body.contains("https://ntfy.example.com"));
        assert!(!ntfy_body.contains("${"));

        let wg_cfg = sys_root.path().join("etc/wireguard/wg0.conf");
        assert_eq!(fs::metadata(&wg_cfg).expect("meta").mode() & 0o777, 0o600);

        let dropin = fs::read_to_string(
            sys_root
                .path()
                .join("etc/containers/systemd/forgejo.container.d/10-publish.conf"),
        )
        .expect("dropin");
        assert!(dropin.contains("PublishPort=10.42.0.10:22:2222/tcp"));

        let nft = fs::read_to_string(sys_root.path().join("etc/nftables.d/vixygrey-server.nft"))
            .expect("nft");
        assert!(nft.contains("iifname \"ens5\""));
        assert!(!nft.contains("${"));

        let rustic_cfg =
            fs::read_to_string(sys_root.path().join("etc/rustic/vixygrey-server.toml"))
                .expect("rustic profile");
        assert!(rustic_cfg.contains("bucket = \"vg-000000-ec2-backups\""));
        assert!(rustic_cfg.contains("region = \"us-west-2\""));
        assert!(rustic_cfg.contains("endpoint = \"https://s3.us-west-2.amazonaws.com\""));
        assert!(!rustic_cfg.contains("${"));

        let freshrss_env = sys_root
            .path()
            .join("etc/vixygrey-server/secrets/freshrss.env");
        assert_eq!(
            fs::metadata(&freshrss_env).expect("meta").mode() & 0o777,
            0o600
        );
        let freshrss_body = fs::read_to_string(&freshrss_env).expect("freshrss.env");
        assert!(freshrss_body.contains("https://rss.example.com"));

        let syncthing_cfg = sys_root
            .path()
            .join("etc/vixygrey-server/secrets/syncthing-config.xml");
        assert_eq!(
            fs::metadata(&syncthing_cfg).expect("meta").mode() & 0o777,
            0o600
        );
        let syncthing_body = fs::read_to_string(&syncthing_cfg).expect("syncthing config");
        assert!(
            syncthing_body.contains("$2a$10$ccccccccccccccccccccccccccccccccccccccccccccccccccccc")
        );
        assert!(syncthing_body.contains("<globalAnnounceEnabled>false</globalAnnounceEnabled>"));
        assert!(!syncthing_body.contains("${"));
    }
}
