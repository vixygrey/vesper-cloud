use std::fs::{self, File};
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use anyhow::{Context, Result, bail};
use aws_sdk_s3::Client as S3Client;
use aws_sdk_ssm::Client as SsmClient;
use sha2::{Digest, Sha256};
use zip::ZipArchive;

pub const DEFAULT_SSM_URI_PARAM: &str = "/vixygrey-server/bundle/s3-uri";
pub const DEFAULT_SSM_SHA_PARAM: &str = "/vixygrey-server/bundle/sha256";
pub const DEFAULT_TARGET_DIR: &str = "/opt/vixygrey-server/host";

/// Parses an `s3://<bucket>/<key>` URI into `(bucket, key)`.
pub fn parse_s3_uri(uri: &str) -> Result<(String, String)> {
    let rest = uri
        .trim()
        .strip_prefix("s3://")
        .ok_or_else(|| anyhow::anyhow!("expected s3:// URI, got '{uri}'"))?;
    let (bucket, key) = rest
        .split_once('/')
        .ok_or_else(|| anyhow::anyhow!("missing object key in s3 URI '{uri}'"))?;
    if bucket.is_empty() || key.is_empty() {
        bail!("invalid s3 URI '{uri}'");
    }
    Ok((bucket.to_string(), key.to_string()))
}

pub fn sha256_file(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    io::copy(&mut file, &mut hasher)?;
    Ok(hex::encode(hasher.finalize()))
}

/// Verifies `archive_path` against `expected_sha256` (failing closed on mismatch)
/// and extracts safely (blocking Zip Slip traversal) into `target_dir` via atomic staging swap.
pub fn verify_and_extract_bundle(
    archive_path: &Path,
    expected_sha256: &str,
    target_dir: &Path,
) -> Result<()> {
    let expected = expected_sha256.trim().to_ascii_lowercase();
    if expected.len() != 64 || !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        bail!("invalid expected SHA-256 digest: '{expected_sha256}'");
    }

    let actual = sha256_file(archive_path)?;
    if actual != expected {
        bail!(
            "bundle SHA-256 mismatch (refusing to extract): expected {expected}, actual {actual}"
        );
    }

    let parent = target_dir
        .parent()
        .ok_or_else(|| anyhow::anyhow!("target_dir has no parent: {}", target_dir.display()))?;
    fs::create_dir_all(parent)?;

    let pid = std::process::id();
    let staging_dir = parent.join(format!(".host-staging-{pid}"));
    let backup_dir = parent.join(format!(".host-prev-{pid}"));
    if staging_dir.exists() {
        fs::remove_dir_all(&staging_dir)?;
    }
    fs::create_dir_all(&staging_dir)?;

    let extract_res = (|| -> Result<()> {
        let file = File::open(archive_path)?;
        let mut archive = ZipArchive::new(file).context("opening bundle zip archive")?;
        archive
            .validate_header_consistency()
            .context("validating bundle zip header consistency")?;
        for idx in 0..archive.len() {
            let mut entry = archive.by_index(idx)?;
            if entry.is_symlink() {
                bail!("refusing symlink entry in bundle zip at index {idx}");
            }
            let Some(enclosed) = entry.enclosed_name() else {
                bail!(
                    "refusing unsafe zip entry path (path traversal): {:?}",
                    entry.name()
                );
            };
            let out_path = staging_dir.join(enclosed);
            if entry.is_dir() {
                fs::create_dir_all(&out_path)?;
            } else {
                if let Some(p) = out_path.parent() {
                    fs::create_dir_all(p)?;
                }
                let mut out_file = File::create(&out_path)?;
                io::copy(&mut entry, &mut out_file)?;
                let mode = if let Some(unix_mode) = entry.unix_mode() {
                    unix_mode & 0o777
                } else if out_path.extension().and_then(|e| e.to_str()) == Some("sh") {
                    0o755
                } else {
                    0o644
                };
                fs::set_permissions(&out_path, fs::Permissions::from_mode(mode))?;
            }
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(err);
    }

    // Swap staged directory into place atomically with rollback if the second rename fails.
    if backup_dir.exists() {
        fs::remove_dir_all(&backup_dir)?;
    }
    let had_existing = target_dir.exists();
    if had_existing {
        fs::rename(target_dir, &backup_dir)?;
    }
    if let Err(err) = fs::rename(&staging_dir, target_dir) {
        if had_existing {
            let _ = fs::rename(&backup_dir, target_dir);
        }
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(err.into());
    }
    if had_existing {
        let _ = fs::remove_dir_all(&backup_dir);
    }

    Ok(())
}

pub async fn fetch_bundle(
    ssm_uri_param: &str,
    ssm_sha_param: &str,
    target_dir: &Path,
) -> Result<()> {
    let sdk_config = aws_config::load_from_env().await;
    let ssm = SsmClient::new(&sdk_config);
    let s3 = S3Client::new(&sdk_config);

    let uri_val = ssm
        .get_parameter()
        .name(ssm_uri_param)
        .send()
        .await
        .with_context(|| format!("reading SSM parameter '{ssm_uri_param}'"))?
        .parameter
        .and_then(|p| p.value)
        .ok_or_else(|| anyhow::anyhow!("SSM parameter '{ssm_uri_param}' has no value"))?;

    let sha_val = ssm
        .get_parameter()
        .name(ssm_sha_param)
        .send()
        .await
        .with_context(|| format!("reading SSM parameter '{ssm_sha_param}'"))?
        .parameter
        .and_then(|p| p.value)
        .ok_or_else(|| anyhow::anyhow!("SSM parameter '{ssm_sha_param}' has no value"))?;

    let (bucket, key) = parse_s3_uri(&uri_val)?;
    let parent = target_dir
        .parent()
        .ok_or_else(|| anyhow::anyhow!("target_dir has no parent: {}", target_dir.display()))?;
    fs::create_dir_all(parent)?;
    let tmp_zip = parent.join(format!(".bundle-{}.zip", std::process::id()));

    let download_res = async {
        let mut resp = s3
            .get_object()
            .bucket(&bucket)
            .key(&key)
            .send()
            .await
            .with_context(|| format!("downloading s3://{bucket}/{key}"))?;
        let mut out = tokio::fs::File::create(&tmp_zip).await?;
        while let Some(chunk) = resp.body.try_next().await? {
            tokio::io::AsyncWriteExt::write_all(&mut out, &chunk).await?;
        }
        tokio::io::AsyncWriteExt::flush(&mut out).await?;
        Ok::<(), anyhow::Error>(())
    }
    .await;

    if let Err(err) = download_res {
        let _ = fs::remove_file(&tmp_zip);
        return Err(err);
    }

    let res = verify_and_extract_bundle(&tmp_zip, &sha_val, target_dir);
    let _ = fs::remove_file(&tmp_zip);
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::tempdir;
    use zip::write::SimpleFileOptions;

    fn make_zip(path: &Path, entries: &[(&str, &[u8], u32)]) {
        let file = File::create(path).expect("create zip");
        let mut writer = zip::ZipWriter::new(file);
        for (name, data, mode) in entries {
            let opts = SimpleFileOptions::default().unix_permissions(*mode);
            writer.start_file(*name, opts).expect("start_file");
            writer.write_all(data).expect("write_all");
        }
        writer.finish().expect("finish zip");
    }

    #[test]
    fn parses_valid_and_rejects_invalid_s3_uris() {
        assert_eq!(
            parse_s3_uri("s3://my-bucket/path/to/bundle.zip").expect("valid"),
            ("my-bucket".to_string(), "path/to/bundle.zip".to_string())
        );
        assert!(parse_s3_uri("https://example.com/a.zip").is_err());
        assert!(parse_s3_uri("s3://bucket-only").is_err());
    }

    #[test]
    fn verifies_sha256_and_extracts_atomically() {
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("bundle.zip");
        make_zip(
            &zip_path,
            &[("bootstrap.sh", b"#!/bin/sh\necho hi\n", 0o755)],
        );
        let sha = sha256_file(&zip_path).expect("sha");
        let target = dir.path().join("host");

        verify_and_extract_bundle(&zip_path, &sha, &target).expect("extract");
        assert_eq!(
            fs::read_to_string(target.join("bootstrap.sh")).expect("read"),
            "#!/bin/sh\necho hi\n"
        );
    }

    #[test]
    fn fails_closed_on_sha256_mismatch_without_modifying_target() {
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("bundle.zip");
        make_zip(&zip_path, &[("bootstrap.sh", b"evil", 0o755)]);
        let target = dir.path().join("host");
        fs::create_dir_all(&target).expect("mkdir");
        fs::write(target.join("bootstrap.sh"), "good").expect("write");

        let bad_sha = "0".repeat(64);
        assert!(verify_and_extract_bundle(&zip_path, &bad_sha, &target).is_err());
        assert_eq!(
            fs::read_to_string(target.join("bootstrap.sh")).expect("read"),
            "good"
        );
    }

    #[test]
    fn rejects_zip_slip_path_traversal() {
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("evil.zip");
        make_zip(&zip_path, &[("../escape.txt", b"nope", 0o644)]);
        let sha = sha256_file(&zip_path).expect("sha");
        let target = dir.path().join("host");

        assert!(verify_and_extract_bundle(&zip_path, &sha, &target).is_err());
        assert!(!dir.path().join("escape.txt").exists());
    }
}
