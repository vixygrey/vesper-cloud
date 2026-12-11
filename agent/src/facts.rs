use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde::Serialize;

const IMDS_BASE: &str = "http://169.254.169.254";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct HostFacts {
    pub aws_region: String,
    pub private_ip: String,
    pub uplink_iface: String,
    pub srv_volume_id: Option<String>,
    pub srv_device: Option<String>,
    pub hosted_zone_id: Option<String>,
}

/// Computes the deterministic Nitro EBS NVMe `/dev/disk/by-id` path for a volume ID.
pub fn ebs_device_path(volume_id: &str) -> String {
    let normalized = volume_id.trim().replace('-', "");
    format!("/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_{normalized}")
}

/// Parses Linux `/proc/net/route` to find the primary IPv4 default-route interface (`Destination == 00000000`).
pub fn parse_proc_net_route(contents: &str) -> Option<String> {
    let mut best: Option<(u32, String)> = None;
    for line in contents.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 7 {
            continue;
        }
        let iface = cols[0];
        let dest = cols[1];
        let flags = u32::from_str_radix(cols[3], 16).unwrap_or(0);
        let metric = cols[6].parse::<u32>().unwrap_or(u32::MAX);
        // RTF_UP = 0x1, default route has destination 00000000
        if dest == "00000000" && (flags & 0x1) != 0 {
            match &best {
                Some((best_metric, _)) if metric >= *best_metric => {}
                _ => best = Some((metric, iface.to_string())),
            }
        }
    }
    best.map(|(_, iface)| iface)
}

/// Parses a `KEY=VALUE` env file (such as `/vixygrey-server/config/host-env`).
pub fn parse_env_map(contents: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for raw in contents.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    map
}

pub async fn fetch_imds_token(client: &reqwest::Client) -> Result<String> {
    let resp = client
        .put(format!("{IMDS_BASE}/latest/api/token"))
        .header("X-aws-ec2-metadata-token-ttl-seconds", "21600")
        .send()
        .await
        .context("requesting IMDSv2 session token")?
        .error_for_status()
        .context("IMDSv2 token endpoint returned error status")?;
    Ok(resp.text().await?.trim().to_string())
}

pub async fn fetch_imds_value(client: &reqwest::Client, token: &str, path: &str) -> Result<String> {
    let resp = client
        .get(format!("{IMDS_BASE}/latest/meta-data/{path}"))
        .header("X-aws-ec2-metadata-token", token)
        .send()
        .await
        .with_context(|| format!("fetching IMDSv2 path '{path}'"))?
        .error_for_status()
        .with_context(|| format!("IMDSv2 path '{path}' returned error status"))?;
    Ok(resp.text().await?.trim().to_string())
}

pub fn detect_uplink_interface() -> Result<String> {
    let route_table = fs::read_to_string("/proc/net/route")
        .context("reading /proc/net/route to detect default uplink interface")?;
    parse_proc_net_route(&route_table)
        .ok_or_else(|| anyhow::anyhow!("no active IPv4 default route found in /proc/net/route"))
}

pub async fn discover_host_facts(host_env_path: Option<&Path>) -> Result<HostFacts> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()?;
    let imds_session = fetch_imds_token(&client).await?;
    let aws_region = fetch_imds_value(&client, &imds_session, "placement/region").await?;
    let private_ip = fetch_imds_value(&client, &imds_session, "local-ipv4").await?;
    let uplink_iface = detect_uplink_interface()?;

    if private_ip.is_empty() || aws_region.is_empty() {
        bail!("IMDSv2 returned empty region or local-ipv4");
    }

    let env_map = match host_env_path {
        Some(p) if p.exists() => parse_env_map(&fs::read_to_string(p)?),
        _ => BTreeMap::new(),
    };

    let srv_volume_id = env_map
        .get("SRV_VOLUME_ID")
        .filter(|v| !v.is_empty())
        .cloned();
    let srv_device = srv_volume_id.as_deref().map(ebs_device_path);
    let hosted_zone_id = env_map
        .get("HOSTED_ZONE_ID")
        .filter(|v| !v.is_empty())
        .cloned();

    Ok(HostFacts {
        aws_region,
        private_ip,
        uplink_iface,
        srv_volume_id,
        srv_device,
        hosted_zone_id,
    })
}

pub fn format_facts_env(facts: &HostFacts) -> String {
    let mut out = String::new();
    out.push_str(&format!("AWS_REGION={}\n", facts.aws_region));
    out.push_str(&format!("PRIVATE_IP={}\n", facts.private_ip));
    out.push_str(&format!("UPLINK_IFACE={}\n", facts.uplink_iface));
    if let Some(vol) = &facts.srv_volume_id {
        out.push_str(&format!("SRV_VOLUME_ID={vol}\n"));
    }
    if let Some(dev) = &facts.srv_device {
        out.push_str(&format!("SRV_DEVICE={dev}\n"));
    }
    if let Some(zone) = &facts.hosted_zone_id {
        out.push_str(&format!("HOSTED_ZONE_ID={zone}\n"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_deterministic_nitro_ebs_device_path() {
        assert_eq!(
            ebs_device_path("vol-0123456789abcdef0"),
            "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0123456789abcdef0"
        );
    }

    #[test]
    fn selects_lowest_metric_default_route_interface() {
        let sample = "\
Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT
wg0\t0000080A\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0
ens6\t00000000\t01002A0A\t0003\t0\t0\t500\t00000000\t0\t0\t0
ens5\t00000000\t01002A0A\t0003\t0\t0\t100\t00000000\t0\t0\t0
";
        assert_eq!(parse_proc_net_route(sample).as_deref(), Some("ens5"));
    }

    #[test]
    fn parses_env_map_ignoring_comments() {
        let env = "# comment\nDOMAIN_NAME=example.com\nSRV_VOLUME_ID=vol-abc123\n\n";
        let parsed = parse_env_map(env);
        assert_eq!(
            parsed.get("DOMAIN_NAME").map(String::as_str),
            Some("example.com")
        );
        assert_eq!(
            parsed.get("SRV_VOLUME_ID").map(String::as_str),
            Some("vol-abc123")
        );
    }
}
