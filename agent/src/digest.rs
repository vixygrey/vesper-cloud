use std::ffi::CString;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::notify;
use anyhow::Result;
use serde::{Deserialize, Serialize};

pub const DEFAULT_DIGEST_NTFY_URL: &str = "http://127.0.0.1:2586/digest";
pub const DEFAULT_STATE_DIR: &str = "/var/lib/yozakura";
pub const DEFAULT_GITHUB_REPO: &str = "vixygrey/vixygrey-server-setup";

#[derive(Debug, Clone)]
pub struct DigestOptions {
    pub ntfy_url: String,
    pub token_file: PathBuf,
    pub bucket_prefix: String,
    pub github_repo: String,
    pub state_dir: PathBuf,
    pub dry_run: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct BackupStatus {
    pub last_snapshot_utc: String,
    pub snapshot_size_human: String,
    pub status: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct VerifyStatus {
    pub last_verify_utc: String,
    pub tool: String,
    pub status: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CertExpiry {
    pub label: String,
    pub days_remaining: i64,
}

#[derive(Debug, Clone)]
pub struct DiskStats {
    pub mount: String,
    pub used_gib: f64,
    pub total_gib: f64,
    pub percent_used: f64,
}

#[derive(Debug, Clone, Default)]
pub struct AlarmSummary {
    pub ok: usize,
    pub alarm: Vec<String>,
    pub insufficient_data: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct CostSummary {
    pub mtd_total_usd: Option<f64>,
    pub mtd_marketplace_usd: Option<f64>,
    pub mtd_bedrock_usd: Option<f64>,
    pub forecast_eom_usd: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct BucketSize {
    pub name: String,
    pub size_gib: f64,
}

#[derive(Debug, Clone)]
pub struct SystemInfo {
    pub generation: String,
    pub flake_rev: String,
    pub reboot_pending: bool,
}

#[derive(Debug, Clone)]
pub struct DigestReport {
    pub generated_utc: String,
    pub backup: Option<BackupStatus>,
    pub verify: Option<VerifyStatus>,
    pub disks: Vec<DiskStats>,
    pub nix_store_gib: Option<f64>,
    pub certs: Vec<CertExpiry>,
    pub alarms: Result<AlarmSummary, String>,
    pub costs: Result<CostSummary, String>,
    pub buckets: Vec<BucketSize>,
    pub system: SystemInfo,
    pub pending_flake_pr: Result<Option<String>, String>,
}

pub async fn run_digest(opts: DigestOptions) -> Result<()> {
    let report = collect_digest(&opts).await;
    let markdown = format_digest_markdown(&report);

    if opts.dry_run {
        println!("{markdown}");
        return Ok(());
    }

    notify::post_ntfy(
        &opts.ntfy_url,
        &opts.token_file,
        "default",
        "yozakura: Weekly Digest",
        "cherry_blossom",
        true,
        &markdown,
    )
    .await?;

    Ok(())
}

async fn collect_digest(opts: &DigestOptions) -> DigestReport {
    let backup = read_json::<BackupStatus>(&opts.state_dir.join("backup-status.json"));
    let verify = read_json::<VerifyStatus>(&opts.state_dir.join("verify-status.json"));
    let certs =
        read_json::<Vec<CertExpiry>>(&opts.state_dir.join("cert-status.json")).unwrap_or_default();

    let mut disks = Vec::new();
    for mount in ["/", "/srv"] {
        if let Some(d) = stat_disk(mount) {
            disks.push(d);
        }
    }
    let nix_store_gib = measure_nix_store_gib();
    let system = read_system_info();

    let aws_cfg = aws_config::load_from_env().await;
    let cw_client = aws_sdk_cloudwatch::Client::new(&aws_cfg);
    let ce_client = aws_sdk_costexplorer::Client::new(&aws_cfg);

    let alarms = fetch_alarm_summary(&cw_client).await;
    let costs = fetch_cost_summary(&ce_client).await;
    let buckets = if opts.bucket_prefix.is_empty() {
        Vec::new()
    } else {
        fetch_bucket_sizes(&cw_client, &opts.bucket_prefix).await
    };
    let pending_flake_pr = check_pending_flake_lock_pr(&opts.github_repo).await;

    let (y, m, d, hh, mm) = utc_parts_from_secs(unix_now_secs());
    DigestReport {
        generated_utc: format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02} UTC"),
        backup,
        verify,
        disks,
        nix_store_gib,
        certs,
        alarms,
        costs,
        buckets,
        system,
        pending_flake_pr,
    }
}

pub fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn stat_disk(mount: &str) -> Option<DiskStats> {
    let c_path = CString::new(Path::new(mount).as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c_path` is NUL-terminated and `stat` is valid writable memory.
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 || stat.f_blocks == 0 {
        return None;
    }
    let frsize = if stat.f_frsize > 0 {
        stat.f_frsize as f64
    } else {
        stat.f_bsize as f64
    };
    let total_bytes = (stat.f_blocks as f64) * frsize;
    let avail_bytes = (stat.f_bavail as f64) * frsize;
    let used_bytes = (total_bytes - avail_bytes).max(0.0);
    let gib = 1024.0 * 1024.0 * 1024.0;
    Some(DiskStats {
        mount: mount.to_string(),
        used_gib: used_bytes / gib,
        total_gib: total_bytes / gib,
        percent_used: (used_bytes / total_bytes) * 100.0,
    })
}

fn measure_nix_store_gib() -> Option<f64> {
    if !Path::new("/nix/store").exists() {
        return None;
    }
    let out = Command::new("du")
        .args(["-sk", "/nix/store"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let kib: f64 = text.split_whitespace().next()?.parse().ok()?;
    Some(kib / (1024.0 * 1024.0))
}

pub fn read_system_info() -> SystemInfo {
    let generation = fs::read_link("/nix/var/nix/profiles/system")
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "unknown".to_string());

    let flake_rev = fs::read_to_string("/etc/yozakura-flake-rev")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string());

    let booted = fs::canonicalize("/run/booted-system/kernel").ok();
    let current = fs::canonicalize("/run/current-system/kernel").ok();
    let reboot_pending = matches!((booted, current), (Some(b), Some(c)) if b != c);

    SystemInfo {
        generation,
        flake_rev,
        reboot_pending,
    }
}

async fn fetch_alarm_summary(client: &aws_sdk_cloudwatch::Client) -> Result<AlarmSummary, String> {
    let resp = client
        .describe_alarms()
        .alarm_name_prefix("yozakura-")
        .send()
        .await
        .map_err(|e| format!("DescribeAlarms failed: {e}"))?;

    let mut summary = AlarmSummary::default();
    for alarm in resp.metric_alarms() {
        let name = alarm.alarm_name().unwrap_or("unnamed").to_string();
        match alarm.state_value().map(|s| s.as_str()) {
            Some("OK") => summary.ok += 1,
            Some("ALARM") => summary.alarm.push(name),
            _ => summary.insufficient_data.push(name),
        }
    }
    Ok(summary)
}

fn unix_now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Howard Hinnant's civil-from-days algorithm: converts days since 1970-01-01 to `(year, month, day)`.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

fn utc_parts_from_secs(secs: i64) -> (i64, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400) as u32;
    let (y, m, d) = civil_from_days(days);
    (y, m, d, sod / 3600, (sod % 3600) / 60)
}

async fn fetch_cost_summary(client: &aws_sdk_costexplorer::Client) -> Result<CostSummary, String> {
    let now_secs = unix_now_secs();
    let (year, month, day, _, _) = utc_parts_from_secs(now_secs);
    let (ey, em, ed) = civil_from_days(now_secs.div_euclid(86_400) + 1);

    let start_str = format!("{year:04}-{month:02}-01");
    let end_str = format!("{ey:04}-{em:02}-{ed:02}");

    let mut summary = CostSummary::default();

    // 1. Month-to-date cost grouped by SERVICE (highlights AWS Marketplace / Claude & Bedrock)
    let usage_interval = aws_sdk_costexplorer::types::DateInterval::builder()
        .start(&start_str)
        .end(&end_str)
        .build()
        .map_err(|e| e.to_string())?;

    let group_def = aws_sdk_costexplorer::types::GroupDefinition::builder()
        .r#type(aws_sdk_costexplorer::types::GroupDefinitionType::Dimension)
        .key("SERVICE")
        .build();

    let resp = client
        .get_cost_and_usage()
        .time_period(usage_interval)
        .granularity(aws_sdk_costexplorer::types::Granularity::Monthly)
        .metrics("UnblendedCost")
        .group_by(group_def)
        .send()
        .await
        .map_err(|e| format!("GetCostAndUsage failed: {e}"))?;

    let mut total = 0.0f64;
    let mut marketplace = 0.0f64;
    let mut bedrock = 0.0f64;

    for result in resp.results_by_time() {
        for group in result.groups() {
            let service = group.keys().first().map(String::as_str).unwrap_or("");
            let amount: f64 = group
                .metrics()
                .and_then(|m| m.get("UnblendedCost"))
                .and_then(|v| v.amount())
                .and_then(|a| a.parse().ok())
                .unwrap_or(0.0);
            total += amount;
            let svc_lower = service.to_ascii_lowercase();
            if svc_lower.contains("marketplace") || svc_lower.contains("anthropic") {
                marketplace += amount;
            }
            if svc_lower.contains("bedrock") {
                bedrock += amount;
            }
        }
    }

    summary.mtd_total_usd = Some(total);
    summary.mtd_marketplace_usd = Some(marketplace);
    summary.mtd_bedrock_usd = Some(bedrock);

    // 2. End-of-month forecast (best-effort; Cost Explorer may decline on the final day of the month)
    let (next_year, next_month) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let today_str = format!("{year:04}-{month:02}-{day:02}");
    let next_month_str = format!("{next_year:04}-{next_month:02}-01");
    if today_str < next_month_str
        && let Ok(forecast_interval) = aws_sdk_costexplorer::types::DateInterval::builder()
            .start(today_str)
            .end(next_month_str)
            .build()
        && let Ok(forecast_resp) = client
            .get_cost_forecast()
            .time_period(forecast_interval)
            .metric(aws_sdk_costexplorer::types::Metric::UnblendedCost)
            .granularity(aws_sdk_costexplorer::types::Granularity::Monthly)
            .send()
            .await
    {
        summary.forecast_eom_usd = forecast_resp
            .total()
            .and_then(|t| t.amount())
            .and_then(|a| a.parse::<f64>().ok());
    }

    Ok(summary)
}

async fn fetch_bucket_sizes(
    client: &aws_sdk_cloudwatch::Client,
    bucket_prefix: &str,
) -> Vec<BucketSize> {
    let suffixes = [
        ("ente-photos", "StandardStorage"),
        ("mail-blobs", "StandardStorage"),
        ("ec2-backups", "StandardStorage"),
        ("drive", "IntelligentTieringFAStorage"),
        ("archive", "DeepArchiveStorage"),
        ("nix-cache", "StandardStorage"),
    ];

    let now_secs = unix_now_secs();
    let start = aws_sdk_cloudwatch::primitives::DateTime::from_secs(now_secs - 3 * 86400);
    let end = aws_sdk_cloudwatch::primitives::DateTime::from_secs(now_secs);

    let mut queries = Vec::new();
    for (idx, (suffix, storage_type)) in suffixes.iter().enumerate() {
        let bucket_name = format!("{bucket_prefix}-{suffix}");
        let metric = aws_sdk_cloudwatch::types::Metric::builder()
            .namespace("AWS/S3")
            .metric_name("BucketSizeBytes")
            .dimensions(
                aws_sdk_cloudwatch::types::Dimension::builder()
                    .name("BucketName")
                    .value(&bucket_name)
                    .build(),
            )
            .dimensions(
                aws_sdk_cloudwatch::types::Dimension::builder()
                    .name("StorageType")
                    .value(*storage_type)
                    .build(),
            )
            .build();

        let stat = aws_sdk_cloudwatch::types::MetricStat::builder()
            .metric(metric)
            .period(86400)
            .stat("Average")
            .build();

        queries.push(
            aws_sdk_cloudwatch::types::MetricDataQuery::builder()
                .id(format!("b{idx}"))
                .label(bucket_name)
                .metric_stat(stat)
                .build(),
        );
    }

    let Ok(resp) = client
        .get_metric_data()
        .start_time(start)
        .end_time(end)
        .set_metric_data_queries(Some(queries))
        .send()
        .await
    else {
        return Vec::new();
    };

    let gib = 1024.0 * 1024.0 * 1024.0;
    resp.metric_data_results()
        .iter()
        .filter_map(|r| {
            let latest = r.values().first().copied()?;
            Some(BucketSize {
                name: r.label().unwrap_or("bucket").to_string(),
                size_gib: latest / gib,
            })
        })
        .collect()
}

#[derive(Debug, Deserialize)]
struct GithubPr {
    number: u64,
    title: String,
    html_url: String,
}

async fn check_pending_flake_lock_pr(github_repo: &str) -> Result<Option<String>, String> {
    let url = format!("https://api.github.com/repos/{github_repo}/pulls?state=open&per_page=20");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .user_agent("yozakura-digest")
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("GitHub API request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("GitHub API returned {}", resp.status()));
    }
    let prs: Vec<GithubPr> = resp
        .json()
        .await
        .map_err(|e| format!("GitHub API parse error: {e}"))?;

    Ok(find_flake_lock_pr(&prs))
}

fn find_flake_lock_pr(prs: &[GithubPr]) -> Option<String> {
    prs.iter()
        .find(|pr| pr.title.to_ascii_lowercase().contains("flake.lock"))
        .map(|pr| format!("#{} {} ({})", pr.number, pr.title, pr.html_url))
}

pub fn format_digest_markdown(r: &DigestReport) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "# yozakura Weekly Digest ({})\n\n",
        r.generated_utc
    ));

    // Backups & verification
    out.push_str("## Backups\n");
    match &r.backup {
        Some(b) => out.push_str(&format!(
            "- Last snapshot: **{}** (`{}`, {})\n",
            b.status, b.last_snapshot_utc, b.snapshot_size_human
        )),
        None => out.push_str("- Last snapshot: not yet recorded\n"),
    }
    match &r.verify {
        Some(v) => out.push_str(&format!(
            "- Weekly verify ({}): **{}** (`{}`)\n",
            v.tool, v.status, v.last_verify_utc
        )),
        None => out.push_str("- Weekly verify: not yet recorded\n"),
    }

    // Disk & Nix store
    out.push_str("\n## Storage\n");
    for d in &r.disks {
        out.push_str(&format!(
            "- `{}`: {:.1} / {:.1} GiB ({:.0}%)\n",
            d.mount, d.used_gib, d.total_gib, d.percent_used
        ));
    }
    if let Some(store_gib) = r.nix_store_gib {
        out.push_str(&format!("- `/nix/store`: {:.2} GiB\n", store_gib));
    }
    if !r.buckets.is_empty() {
        out.push_str("- S3 buckets:\n");
        for b in &r.buckets {
            out.push_str(&format!("  - `{}`: {:.2} GiB\n", b.name, b.size_gib));
        }
    }

    // Certificates
    out.push_str("\n## TLS Certificates\n");
    if r.certs.is_empty() {
        out.push_str("- No certificate status recorded yet\n");
    } else {
        for c in &r.certs {
            out.push_str(&format!(
                "- `{}`: **{} days** remaining\n",
                c.label, c.days_remaining
            ));
        }
    }

    // CloudWatch alarms
    out.push_str("\n## CloudWatch Alarms\n");
    match &r.alarms {
        Ok(a) => {
            out.push_str(&format!(
                "- OK: {} | ALARM: {} | INSUFFICIENT_DATA: {}\n",
                a.ok,
                a.alarm.len(),
                a.insufficient_data.len()
            ));
            if !a.alarm.is_empty() {
                out.push_str(&format!("- Alarming: {}\n", a.alarm.join(", ")));
            }
        }
        Err(e) => out.push_str(&format!("- Unavailable ({e})\n")),
    }

    // AWS Cost & Bedrock / Marketplace
    out.push_str("\n## AWS Cost (Month-to-Date)\n");
    match &r.costs {
        Ok(c) => {
            if let Some(total) = c.mtd_total_usd {
                out.push_str(&format!("- MTD total: **${total:.2}**\n"));
            }
            if let Some(mkt) = c.mtd_marketplace_usd {
                out.push_str(&format!(
                    "- AWS Marketplace (Claude/Bedrock): **${mkt:.2}**\n"
                ));
            }
            if let Some(br) = c.mtd_bedrock_usd {
                out.push_str(&format!("- Amazon Bedrock direct: **${br:.2}**\n"));
            }
            if let Some(fc) = c.forecast_eom_usd {
                out.push_str(&format!("- End-of-month forecast: **${fc:.2}**\n"));
            }
        }
        Err(e) => out.push_str(&format!("- Unavailable ({e})\n")),
    }

    // System & flake status
    out.push_str("\n## NixOS System\n");
    out.push_str(&format!(
        "- Generation: `{}` (rev `{}`)\n",
        r.system.generation, r.system.flake_rev
    ));
    out.push_str(&format!(
        "- Kernel reboot pending: {}\n",
        if r.system.reboot_pending {
            "yes (scheduled 05:30 UTC)"
        } else {
            "no"
        }
    ));
    match &r.pending_flake_pr {
        Ok(Some(pr)) => out.push_str(&format!("- Pending `flake.lock` PR: {pr}\n")),
        Ok(None) => out.push_str("- Pending `flake.lock` PR: none\n"),
        Err(e) => out.push_str(&format!("- Pending `flake.lock` PR: unavailable ({e})\n")),
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_complete_markdown_digest_including_marketplace_cost_and_flake_pr() {
        let report = DigestReport {
            generated_utc: "2026-12-13 23:00 UTC".into(),
            backup: Some(BackupStatus {
                last_snapshot_utc: "2026-12-13T03:18:00Z".into(),
                snapshot_size_human: "2.4 GiB".into(),
                status: "OK".into(),
            }),
            verify: Some(VerifyStatus {
                last_verify_utc: "2026-12-13T03:45:00Z".into(),
                tool: "restic check 5%".into(),
                status: "OK".into(),
            }),
            disks: vec![DiskStats {
                mount: "/".into(),
                used_gib: 8.2,
                total_gib: 30.0,
                percent_used: 27.3,
            }],
            nix_store_gib: Some(5.4),
            certs: vec![
                CertExpiry {
                    label: "*.example.com".into(),
                    days_remaining: 74,
                },
                CertExpiry {
                    label: "mail.example.com".into(),
                    days_remaining: 68,
                },
            ],
            alarms: Ok(AlarmSummary {
                ok: 4,
                alarm: vec![],
                insufficient_data: vec![],
            }),
            costs: Ok(CostSummary {
                mtd_total_usd: Some(18.42),
                mtd_marketplace_usd: Some(6.15),
                mtd_bedrock_usd: Some(0.40),
                forecast_eom_usd: Some(36.10),
            }),
            buckets: vec![BucketSize {
                name: "vg-000000-ente-photos".into(),
                size_gib: 42.5,
            }],
            system: SystemInfo {
                generation: "system-14-link".into(),
                flake_rev: "abcdef123456".into(),
                reboot_pending: false,
            },
            pending_flake_pr: Ok(Some(
                "#99 chore(nix): update flake.lock (https://github.com/vixygrey/vixygrey-server-setup/pull/99)".into(),
            )),
        };

        let md = format_digest_markdown(&report);
        assert!(md.contains("yozakura Weekly Digest"));
        assert!(md.contains("AWS Marketplace (Claude/Bedrock): **$6.15**"));
        assert!(md.contains("*.example.com`: **74 days**"));
        assert!(md.contains("vg-000000-ente-photos`: 42.50 GiB"));
        assert!(md.contains("system-14-link"));
        assert!(md.contains("#99 chore(nix): update flake.lock"));
    }

    #[test]
    fn matches_flake_lock_pr_case_insensitively() {
        let prs = vec![
            GithubPr {
                number: 10,
                title: "feat(nix): add miniflux".into(),
                html_url: "https://example.com/10".into(),
            },
            GithubPr {
                number: 11,
                title: "chore(nix): update flake.lock".into(),
                html_url: "https://example.com/11".into(),
            },
        ];
        let hit = find_flake_lock_pr(&prs).expect("match");
        assert!(hit.contains("#11"));
    }
}
