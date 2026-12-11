use std::fs;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail};

use crate::facts::parse_env_map;
use crate::secret::SecretString;

pub const DEFAULT_NTFY_URL: &str = "http://127.0.0.1:2586/alerts";
pub const DEFAULT_TOKEN_FILE: &str = "/etc/vixygrey-server/secrets/ntfy-alert.env";

pub fn load_ntfy_token(token_file: &Path) -> Result<SecretString> {
    let raw = fs::read_to_string(token_file)
        .with_context(|| format!("reading ntfy token file '{}'", token_file.display()))?;
    let map = parse_env_map(&raw);
    let Some(token) = map.get("NTFY_TOKEN").filter(|v| !v.is_empty()) else {
        bail!("NTFY_TOKEN missing or empty in '{}'", token_file.display());
    };
    Ok(SecretString::new(token.clone()))
}

pub fn validate_priority(priority: &str) -> Result<&str> {
    match priority {
        "min" | "low" | "default" | "high" | "urgent" | "1" | "2" | "3" | "4" | "5" => Ok(priority),
        other => bail!("invalid ntfy priority '{other}'"),
    }
}

pub async fn send_notification(
    url: &str,
    token_file: &Path,
    priority: &str,
    title: &str,
    message: &str,
) -> Result<()> {
    let prio = validate_priority(priority)?;
    let token = load_ntfy_token(token_file)?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?;

    client
        .post(url)
        .header("Authorization", format!("Bearer {}", token.expose_secret()))
        .header("Title", title)
        .header("Priority", prio)
        .body(message.to_string())
        .send()
        .await
        .with_context(|| format!("posting alert to '{url}'"))?
        .error_for_status()
        .with_context(|| format!("ntfy endpoint '{url}' rejected alert"))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn loads_token_from_env_file_as_redacted_secret() {
        let dir = tempdir().expect("tempdir");
        let f = dir.path().join("ntfy-alert.env");
        fs::write(&f, "NTFY_TOKEN=tk_example_secret_token\n").expect("write");

        let tok = load_ntfy_token(&f).expect("load");
        assert_eq!(format!("{tok:?}"), "[REDACTED]");
        assert_eq!(tok.expose_secret(), "tk_example_secret_token");
    }

    #[test]
    fn rejects_missing_token_and_invalid_priority() {
        let dir = tempdir().expect("tempdir");
        let f = dir.path().join("empty.env");
        fs::write(&f, "OTHER=1\n").expect("write");
        assert!(load_ntfy_token(&f).is_err());
        assert!(validate_priority("critical").is_err());
        assert_eq!(validate_priority("high").expect("high"), "high");
    }
}
