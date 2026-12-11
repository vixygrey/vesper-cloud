use std::path::Path;
use std::process::Command;

use crate::digest::{BackupStatus, DiskStats, SystemInfo, read_json, read_system_info, stat_disk};

// Plain-ANSI 24-bit Dracula-Sakura accents (rose = active/header, red = down, lilac = labels,
// mint = healthy metric, comment = muted, reset).
const ANSI_ROSE: &str = "\x1b[38;2;255;159;227m";
const ANSI_RED: &str = "\x1b[38;2;255;122;168m";
const ANSI_LILAC: &str = "\x1b[38;2;212;178;255m";
const ANSI_MINT: &str = "\x1b[38;2;138;247;207m";
const ANSI_MUTED: &str = "\x1b[38;2;138;136;199m";
const ANSI_BOLD: &str = "\x1b[1m";
const ANSI_RESET: &str = "\x1b[0m";

pub const MONITORED_UNITS: &[(&str, &str)] = &[
    ("wireguard-wg0", "wg0"),
    ("blocky", "blocky"),
    ("caddy", "caddy"),
    ("soft-serve", "soft-serve"),
    ("stalwart-mail", "stalwart"),
    ("ntfy-sh", "ntfy"),
    ("postgresql", "postgres"),
    ("miniflux", "miniflux"),
    ("atuin", "atuin"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnitState {
    Active,
    FailedOrInactive,
    NotInstalled,
}

#[derive(Debug, Clone)]
pub struct MotdSnapshot {
    pub system: SystemInfo,
    pub units: Vec<(String, UnitState)>,
    pub backup: Option<BackupStatus>,
    pub disks: Vec<DiskStats>,
}

pub fn render_motd(state_dir: &Path) -> String {
    let snapshot = collect_motd(state_dir);
    format_motd_ansi(&snapshot)
}

fn collect_motd(state_dir: &Path) -> MotdSnapshot {
    let system = read_system_info();
    let backup = read_json::<BackupStatus>(&state_dir.join("backup-status.json"));

    let mut disks = Vec::new();
    for mount in ["/", "/srv"] {
        if let Some(d) = stat_disk(mount) {
            disks.push(d);
        }
    }

    let units = MONITORED_UNITS
        .iter()
        .map(|(unit, label)| ((*label).to_string(), probe_systemd_unit(unit)))
        .collect();

    MotdSnapshot {
        system,
        units,
        backup,
        disks,
    }
}

fn probe_systemd_unit(unit: &str) -> UnitState {
    let Ok(out) = Command::new("systemctl")
        .args(["show", "-p", "LoadState", "-p", "ActiveState", unit])
        .output()
    else {
        return UnitState::NotInstalled;
    };

    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut load_state = "";
    let mut active_state = "";
    for line in stdout.lines() {
        if let Some(v) = line.strip_prefix("LoadState=") {
            load_state = v.trim();
        } else if let Some(v) = line.strip_prefix("ActiveState=") {
            active_state = v.trim();
        }
    }

    if load_state == "not-found" || load_state.is_empty() {
        UnitState::NotInstalled
    } else if active_state == "active" {
        UnitState::Active
    } else {
        UnitState::FailedOrInactive
    }
}

pub fn format_motd_ansi(s: &MotdSnapshot) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "\n{ANSI_BOLD}{ANSI_ROSE}🌙 vesperine{ANSI_RESET} {ANSI_MUTED}({} · rev {}){ANSI_RESET}\n",
        s.system.generation, s.system.flake_rev
    ));

    // Services row (rose = up, red = down, muted = not installed yet)
    out.push_str(&format!("{ANSI_LILAC}services:{ANSI_RESET} "));
    let parts: Vec<String> = s
        .units
        .iter()
        .map(|(label, state)| match state {
            UnitState::Active => format!("{ANSI_ROSE}● {label}{ANSI_RESET}"),
            UnitState::FailedOrInactive => format!("{ANSI_RED}✕ {label}{ANSI_RESET}"),
            UnitState::NotInstalled => format!("{ANSI_MUTED}○ {label}{ANSI_RESET}"),
        })
        .collect();
    out.push_str(&parts.join("  "));
    out.push('\n');

    // Disks
    if !s.disks.is_empty() {
        let disk_parts: Vec<String> = s
            .disks
            .iter()
            .map(|d| {
                let color = if d.percent_used >= 75.0 {
                    ANSI_RED
                } else {
                    ANSI_MINT
                };
                format!(
                    "{} {color}{:.1}/{:.1}G ({:.0}%){ANSI_RESET}",
                    d.mount, d.used_gib, d.total_gib, d.percent_used
                )
            })
            .collect();
        out.push_str(&format!(
            "{ANSI_LILAC}storage:{ANSI_RESET}  {}\n",
            disk_parts.join("   ")
        ));
    }

    // Last backup + reboot flag
    let backup_line = match &s.backup {
        Some(b) => format!(
            "{ANSI_MINT}{}{ANSI_RESET} ({}, {})",
            b.status, b.last_snapshot_utc, b.snapshot_size_human
        ),
        None => format!("{ANSI_MUTED}no backup recorded yet{ANSI_RESET}"),
    };
    out.push_str(&format!(
        "{ANSI_LILAC}backup:{ANSI_RESET}   {backup_line}\n"
    ));

    if s.system.reboot_pending {
        out.push_str(&format!(
            "{ANSI_RED}kernel:{ANSI_RESET}   reboot pending (scheduled 05:30 UTC)\n"
        ));
    }
    out.push('\n');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_dracula_sakura_ansi_motd_with_up_and_down_states() {
        let snap = MotdSnapshot {
            system: SystemInfo {
                generation: "system-7-link".into(),
                flake_rev: "123456789abc".into(),
                reboot_pending: true,
            },
            units: vec![
                ("caddy".into(), UnitState::Active),
                ("stalwart".into(), UnitState::FailedOrInactive),
                ("atuin".into(), UnitState::NotInstalled),
            ],
            backup: Some(BackupStatus {
                last_snapshot_utc: "2026-12-13T03:18:00Z".into(),
                snapshot_size_human: "1.9 GiB".into(),
                status: "OK".into(),
            }),
            disks: vec![DiskStats {
                mount: "/srv".into(),
                used_gib: 12.0,
                total_gib: 40.0,
                percent_used: 30.0,
            }],
        };

        let rendered = format_motd_ansi(&snap);
        assert!(rendered.contains("🌙 vesperine"));
        assert!(rendered.contains("system-7-link"));
        assert!(rendered.contains(&format!("{ANSI_ROSE}● caddy")));
        assert!(rendered.contains(&format!("{ANSI_RED}✕ stalwart")));
        assert!(rendered.contains("reboot pending"));
        assert!(!rendered.contains("<img"));
    }
}
