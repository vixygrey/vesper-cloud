use std::fs;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail};

use crate::secret::SecretString;

pub const DEFAULT_TOKEN_FILE: &str = "/run/secrets/ntfy-server-token";

/// Loads a Bearer token from either a raw single-line file (`/run/secrets/ntfy-server-token`)
/// or an `NTFY_TOKEN=...` environment file, wrapping it in a redacting `SecretString`.
pub fn load_ntfy_token(token_file: &Path) -> Result<SecretString> {
    let raw = fs::read_to_string(token_file)
        .with_context(|| format!("reading ntfy token file '{}'", token_file.display()))?;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(val) = trimmed.strip_prefix("NTFY_TOKEN=") {
            let cleaned = val.trim().trim_matches('"').trim_matches('\'');
            if !cleaned.is_empty() {
                return Ok(SecretString::new(cleaned));
            }
        } else if !trimmed.contains('=') {
            return Ok(SecretString::new(trimmed));
        }
    }

    bail!("no usable ntfy token found in '{}'", token_file.display())
}

pub fn validate_priority(priority: &str) -> Result<&str> {
    match priority {
        "min" | "low" | "default" | "high" | "urgent" | "1" | "2" | "3" | "4" | "5" => Ok(priority),
        other => bail!("invalid ntfy priority '{other}'"),
    }
}

pub async fn post_ntfy(
    url: &str,
    token_file: &Path,
    priority: &str,
    title: &str,
    tags: &str,
    markdown: bool,
    body: &str,
) -> Result<()> {
    let prio = validate_priority(priority)?;
    let token = load_ntfy_token(token_file)?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()?;

    let mut req = client
        .post(url)
        .header("Authorization", format!("Bearer {}", token.expose_secret()))
        .header("Title", title)
        .header("Priority", prio)
        .header("Tags", tags)
        .body(body.to_string());

    if markdown {
        req = req.header("Markdown", "yes");
    }

    req.send()
        .await
        .with_context(|| format!("posting message to '{url}'"))?
        .error_for_status()
        .with_context(|| format!("ntfy endpoint '{url}' rejected message"))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn loads_raw_or_env_ntfy_token_as_redacted_secret() {
        let dir = tempdir().expect("tempdir");

        let raw_file = dir.path().join("ntfy-server-token");
        fs::write(&raw_file, "tk_raw_example_token\n").expect("write");
        let raw_tok = load_ntfy_token(&raw_file).expect("load raw");
        assert_eq!(format!("{raw_tok:?}"), "[REDACTED]");
        assert_eq!(raw_tok.expose_secret(), "tk_raw_example_token");

        let env_file = dir.path().join("ntfy-alert.env");
        fs::write(&env_file, "NTFY_TOKEN=tk_env_example_token\n").expect("write");
        let env_tok = load_ntfy_token(&env_file).expect("load env");
        assert_eq!(env_tok.expose_secret(), "tk_env_example_token");
    }

    #[test]
    fn rejects_empty_token_and_invalid_priority() {
        let dir = tempdir().expect("tempdir");
        let empty = dir.path().join("empty");
        fs::write(&empty, "# comment only\nOTHER=1\n").expect("write");
        assert!(load_ntfy_token(&empty).is_err());
        assert!(validate_priority("critical").is_err());
        assert_eq!(validate_priority("default").expect("default"), "default");
    }
}
