use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

use thiserror::Error;

use crate::secret::SecretString;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum TemplateError {
    #[error("unclosed placeholder starting at byte offset {offset} in template '{template}'")]
    UnclosedPlaceholder { template: String, offset: usize },

    #[error("empty placeholder '${{}}' at byte offset {offset} in template '{template}'")]
    EmptyPlaceholder { template: String, offset: usize },

    #[error(
        "variable '{var}' in template '{template}' is not in the template's declared allowlist"
    )]
    UndeclaredVariable { template: String, var: String },

    #[error("variable '{var}' in template '{template}' is undefined")]
    UndefinedVariable { template: String, var: String },
}

/// Strictly renders `${VAR}` placeholders against an explicit per-template variable allowlist.
/// Any undefined or non-allowlisted `${...}` fails closed with `TemplateError`.
/// Non-placeholder `$` sequences (such as bcrypt `$2y$10$...` hashes) pass through verbatim.
pub fn render_strict(
    template_name: &str,
    input: &str,
    allowlist: &[&str],
    vars: &BTreeMap<String, SecretString>,
) -> Result<String, TemplateError> {
    let allowed: HashSet<&str> = allowlist.iter().copied().collect();
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
            let start = i + 2;
            let Some(rel_end) = input[start..].find('}') else {
                return Err(TemplateError::UnclosedPlaceholder {
                    template: template_name.to_string(),
                    offset: i,
                });
            };
            let end = start + rel_end;
            let var_name = &input[start..end];
            if var_name.is_empty() {
                return Err(TemplateError::EmptyPlaceholder {
                    template: template_name.to_string(),
                    offset: i,
                });
            }
            if !allowed.contains(var_name) {
                return Err(TemplateError::UndeclaredVariable {
                    template: template_name.to_string(),
                    var: var_name.to_string(),
                });
            }
            let Some(val) = vars.get(var_name) else {
                return Err(TemplateError::UndefinedVariable {
                    template: template_name.to_string(),
                    var: var_name.to_string(),
                });
            };
            out.push_str(val.expose_secret());
            i = end + 1;
        } else {
            let ch = input[i..]
                .chars()
                .next()
                .expect("valid UTF-8 char boundary");
            out.push(ch);
            i += ch.len_utf8();
        }
    }

    Ok(out)
}

/// Atomically writes bytes to `dest` with explicit Unix `mode` set at file creation time
/// (preventing any race window where `0600` secret files are readable by other users).
pub fn write_atomic(dest: &Path, content: &[u8], mode: u32) -> anyhow::Result<()> {
    let parent = dest
        .parent()
        .ok_or_else(|| anyhow::anyhow!("destination path has no parent: {}", dest.display()))?;
    fs::create_dir_all(parent)?;

    let file_name = dest
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| anyhow::anyhow!("invalid destination filename: {}", dest.display()))?;
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}", std::process::id()));

    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(mode)
        .open(&tmp_path)?;

    if let Err(err) = (|| -> std::io::Result<()> {
        file.set_permissions(fs::Permissions::from_mode(mode))?;
        file.write_all(content)?;
        file.sync_all()?;
        Ok(())
    })() {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }
    drop(file);

    fs::rename(&tmp_path, dest)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt;
    use tempfile::tempdir;

    fn make_vars(pairs: &[(&str, &str)]) -> BTreeMap<String, SecretString> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), SecretString::new(*v)))
            .collect()
    }

    #[test]
    fn renders_allowlisted_vars_and_preserves_bcrypt_dollars() {
        let vars = make_vars(&[
            ("DOMAIN_NAME", "example.com"),
            (
                "HASH",
                "$2y$10$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            ),
        ]);
        let rendered = render_strict(
            "server.yml.tmpl",
            "base-url: https://ntfy.${DOMAIN_NAME}\nuser: admin:${HASH}:admin\n",
            &["DOMAIN_NAME", "HASH"],
            &vars,
        )
        .expect("render should succeed");
        assert!(rendered.contains("https://ntfy.example.com"));
        assert!(rendered.contains("$2y$10$aaaa"));
    }

    #[test]
    fn rejects_undeclared_variable_outside_allowlist() {
        let vars = make_vars(&[("DOMAIN_NAME", "example.com"), ("SECRET_KEY", "top-secret")]);
        let err = render_strict(
            "public.tmpl",
            "host=${DOMAIN_NAME}\nleak=${SECRET_KEY}\n",
            &["DOMAIN_NAME"],
            &vars,
        )
        .expect_err("undeclared variable must fail");
        assert_eq!(
            err,
            TemplateError::UndeclaredVariable {
                template: "public.tmpl".to_string(),
                var: "SECRET_KEY".to_string(),
            }
        );
    }

    #[test]
    fn rejects_undefined_allowlisted_variable() {
        let vars = make_vars(&[("DOMAIN_NAME", "example.com")]);
        let err = render_strict(
            "cfg.tmpl",
            "domain=${DOMAIN_NAME}\nmissing=${MISSING_VAR}\n",
            &["DOMAIN_NAME", "MISSING_VAR"],
            &vars,
        )
        .expect_err("undefined variable must fail");
        assert_eq!(
            err,
            TemplateError::UndefinedVariable {
                template: "cfg.tmpl".to_string(),
                var: "MISSING_VAR".to_string(),
            }
        );
    }

    #[test]
    fn rejects_unclosed_placeholder() {
        let vars = make_vars(&[("DOMAIN_NAME", "example.com")]);
        let err = render_strict("bad.tmpl", "x=${DOMAIN_NAME", &["DOMAIN_NAME"], &vars)
            .expect_err("unclosed placeholder must fail");
        assert!(matches!(err, TemplateError::UnclosedPlaceholder { .. }));
    }

    #[test]
    fn atomic_write_enforces_0600_mode() {
        let dir = tempdir().expect("tempdir");
        let target = dir.path().join("secrets/api.env");
        write_atomic(&target, b"TOKEN=secret\n", 0o600).expect("write_atomic");
        let meta = fs::metadata(&target).expect("metadata");
        assert_eq!(meta.mode() & 0o777, 0o600);
        assert_eq!(fs::read_to_string(&target).expect("read"), "TOKEN=secret\n");
    }
}
