# Self-Hosted Cloud, AI & Privacy Gateway on AWS — Project Overview

> **Status:** Architecture Narrative (Rev 3). For normative implementation details, exact image versions/digests, paths, and acceptance criteria, see [`specs/design.md`](./specs/design.md) and [`specs/requirements.md`](./specs/requirements.md) (precedence defined in [`AGENTS.md`](./AGENTS.md) §5).
> **Project / Host Identifiers:** `vixygrey-server` (SSM secrets prefix `/vixygrey-server/secrets/*`, non-identifying S3 `bucketPrefix` such as `vg-000000`); NixOS host **`yozakura`** (Dracula-Sakura theme from pinned `vixygrey-linux-setup` `theme/palette.json`).
> **Convention:** `<domain>` is the apex domain you own; `<region>` is the AWS region.

---

## Contents

1. [Purpose & Scope](#1-purpose--scope)
2. [Design Principles](#2-design-principles)
3. [Architecture at a Glance](#3-architecture-at-a-glance)
4. [AWS Infrastructure](#4-aws-infrastructure)
5. [Network & Access Model](#5-network--access-model)
6. [Service Catalog](#6-service-catalog)
7. [Mail Architecture](#7-mail-architecture)
8. [Identity, Credentials & Secrets](#8-identity-credentials--secrets)
9. [Data Placement & Storage](#9-data-placement--storage)
10. [Backup & Disaster Recovery](#10-backup--disaster-recovery)
11. [Updates & Patching](#11-updates--patching)
12. [Monitoring & Alerting](#12-monitoring--alerting)
13. [Client Ecosystem](#13-client-ecosystem)
14. [AI / Bedrock Integration](#14-ai--bedrock-integration)
15. [Capacity & Cost](#15-capacity--cost)
16. [Repository Layout & Deliverables](#16-repository-layout--deliverables)
17. [Deployment Sequence](#17-deployment-sequence)
18. [Decisions](#18-decisions)
19. [Risks & Mitigations](#19-risks--mitigations)
20. [Glossary](#20-glossary)

---

## 1. Purpose & Scope

### 1.1 Objective

Replace a set of commercial cloud services with modular, open-source services that I own, running on one hardened AWS host. All of it is provisioned with AWS CDK (TypeScript) and used from terminal-first desktops and a de-Googled Android phone.

### 1.2 Replacement map

| Commercial service | Replacement | Notes |
|---|---|---|
| Gmail / Google Workspace mail | **Stalwart 1.x** (SMTP/IMAP/JMAP) + **Amazon SES** relay | Outbound via SES for deliverability |
| Google Calendar / Contacts / Tasks | **Stalwart 1.x** CalDAV (incl. VTODO tasks) / CardDAV | Default VTODO task list provisioned (`ADR-0021`) |
| Google Drive & cold archives | **S3 + `rclone crypt`** direct from devices (no file server on EC2) | End-to-end encrypted (`-drive` + `us-east-2` replica; `-archive` in Deep Archive with Object Lock); see `ADR-0019` |
| Google Photos | **Ente** (`museum` API only, VPN-only) on S3 | End-to-end encrypted; web apps dropped (`ADR-0021`) |
| GitHub (private repos, vault, dotfiles) | **`soft-serve`** (VPN-only SSH `:22` + HTTPS Git) | Hosts private repos, secrets repo, Obsidian vault, and `chezmoi` dotfiles (`ADR-0021`) |
| Bitwarden (service) | **Your own Git-synced secret manager**, with **`soft-serve`** as its VPN-only remote | Encrypted on the client; `pre-receive` hook protects default branch (`ADR-0015`, `ADR-0021`) |
| Pushover & agent notifications | **`ntfy`** (+ UnifiedPush, `alerts`, `digest`, `agents`) | Public HTTPS; write-only desktop token for `agents` (`ADR-0021`) |
| Feedly | **Miniflux** (VPN-only, shared PostgreSQL) | Native API (desktop) + Fever/Google Reader APIs (phone) + Dracula-Sakura CSS (`ADR-0021`) |
| Pocket / bookmarking | **Obsidian vault** (synced over `soft-serve`) | Saved with web clipper; no server app (`ADR-0021`) |
| Shell history sync | **Atuin** (VPN-only, shared PostgreSQL) | End-to-end encrypted on clients; registration closed (`ADR-0021`) |
| Commercial VPN (partial) | **WireGuard** + **Blocky** | Trusted egress + split-horizon DNS filtering, *not* anonymity |
| Hosted AI coding tools | **Amazon Bedrock** from the desktop harness | Direct HTTPS via IAM Identity Center (`ADR-0004`) |
| Host ops / backups / digest | **`yozakura`** Rust binary (`secrets`, `digest`, `motd`) + **`rustic`** + **`restic`** (verifier) | Weekly digest to ntfy; reverse proxy is Caddy (Ferron deferred after PoC) |
### 1.3 Non-goals (v1)

- High availability. This is a single host in a single AZ; recovery comes from backups.
- Collaborative document and spreadsheet editing (Google Docs/Sheets equivalent).
- CI runners on the host.
- Anonymity-grade VPN.
- Multi-user or family tenancy beyond basic account creation by the admin.
- Any regulated data (PHI, PCI). Nothing in this design is built for compliance scope.
- Third-party file sharing, browser file management (`ADR-0019`), web photo galleries (Ente API-only), and a dedicated bookmark server (bookmarks live in the Obsidian vault, `ADR-0021`).
### 1.4 Success criteria

1. `cdk deploy` from a clean account plus documented manual steps produces a working stack.
2. A full **bare-metal restore** onto a fresh instance completes inside the RTO in §10 without editing client configs.
3. An external `nmap` scan shows only the ports listed in §5.2.
4. Every admin UI is unreachable off-VPN and reachable on-VPN.
5. Steady-state cost stays within the budget in §15.

---

## 2. Design Principles

| # | Principle | What it means in practice |
|---|---|---|
| P1 | **Everything as code** | AWS CDK defines every AWS resource; `flake.nix` defines the entire `yozakura` NixOS host. Nothing is configured by hand except the documented manual steps. |
| P2 | **Small, single-purpose services** | 9 native Go/Rust/PostgreSQL services, no monoliths, one systemd-sandboxed unit per concern. |
| P3 | **Declarative NixOS host** | NixOS (`nixos-26.11`) configured by a flake (`ADR-0020`, `ADR-0021`): 100% native systemd-sandboxed modules (`<= 4.0` exposure), zero OCI containers required. |
| P4 | **Minimal long-lived credentials** | Use the instance profile and IMDSv2 on EC2 and IAM Identity Center on devices. Server secrets live in SSM and materialize into tmpfs `/run/secrets` (`0400`), never `/nix/store`. |
| P5 | **VPN-only by default** | Only Mail (`25/465/587/993`), HTTPS `443` (`mail.` public paths + `ntfy.`), and WireGuard (`51820/udp`) face the internet. Everything else (`soft-serve`, Miniflux, Ente API, Atuin, Blocky, host `sshd` `:2222`, admin paths) is strictly VPN-only (`ADR-0021`). |
| P6 | **Recoverable by construction** | Keys are generated once and stored off-box. Host state is reproducible from `flake.lock` with 10-generation rollback. S3 buckets are versioned and the instance can't purge them. |
| P7 | **Controlled updates** | `system.autoUpgrade` stays off. Weekly `flake.lock` PRs build in CI, sign into S3, and switch via `Selfhost-Switch`; kernel changes reboot in the `05:30 UTC` window. |
| P8 | **Fits a small Graviton host** | Host never evaluates or builds Nix configs; all 9 native services total ~1.3 GB (`t4g.medium`, with a Phase 5 sizing check for `t4g.small`). |

---

## 3. Architecture at a Glance

```
                               Internet
                                  │
            ┌─────────────────────┼──────────────────────────┐
            │ Public DNS (Route 53)                          │
            │  mail.<domain>, ntfy.<domain>  →  Elastic IP   │
            │  (+ MX, SPF, DKIM, DMARC, SRV; NO VPN names)   │
            └─────────────────────┬──────────────────────────┘
                                  │
                     ┌────────────▼────────────┐   Security Group (6 rules):
                     │ yozakura · t4g.medium   │   TCP 25, 443, 465, 587, 993
                     │ NixOS nixos-26.11 flake │   UDP 51820 (NO public 22/80)
                     │ native nftables FW      │
                     └────────────┬────────────┘
        ┌──────────────────────────┼──────────────────────────────────┐
        │ ens5 (private IP / EIP)  │                wg0 10.8.0.1/24   │
        │                          │                                  │
        │  ┌───────────────────────▼───────┐   ┌─────────────────────┐│
        │  │ Caddy :443/tcp ONLY           │   │ sshd   10.8.0.1:2222││
        │  │  wildcard *.<domain> DNS-01   │   │ soft-serve :22 (SSH)││
        │  │  public: mail. (DAV/JMAP),ntfy│   │ Blocky 10.8.0.1:53  ││
        │  │  VPN-only: git/rss/photos/atuin   │  (split-horizon DNS)││
        │  └───────┬───────────────────────┘   └─────────────────────┘│
        │          │ 127.0.0.1 / /run/postgresql (systemd sandboxed)  │
        │  ┌───────▼──────────────────────────────────────────────┐   │
        │  │ Stalwart 1.x (+ VTODO) · soft-serve · ntfy           │   │
        │  │ PostgreSQL 16 (Ente museum API · Miniflux · Atuin)   │   │
        │  └───┬─────────────┬──────────────┬─────────────────────┘   │
        │      │:25/465/587/993 direct      │ /srv on EBS (by-label)  │
        └──────┼─────────────┼──────────────┼─────────────────────────┘
               │             │              │
      SES relay:587   S3 Gateway Endpoint   rustic (daily) + nix-cache (pull)
               │             │              │
        ┌──────▼───┐  ┌──────▼──────────────▼────────────┐   ┌───────────────┐
        │ Amazon   │  │ S3 (EC2): ente-photos | mail-blobs│  │ CloudWatch &  │
        │ SES      │  │   ec2-backups | nix-cache (RO)    │  │ R53 health →  │
        └──────────┘  └──────────────────────────────────┘   │ SNS → email   │
                                                             └───────────────┘
   Clients (direct HTTPS to AWS S3 & Bedrock via IAM Identity Center)
   ├── Desktop (Linux/macOS) — WireGuard 10.8.0.3 (split tunnel); JMAP, CalDAV (incl.
   │                           VTODO), CardDAV, soft-serve SSH (secrets, vault, chezmoi),
   │                           Miniflux native API, Atuin, ntfy agents; rclone crypt → S3
   │                           (-drive & -archive); Bedrock via own SSO creds
   └── Phone (CalyxOS)       — WireGuard 10.8.0.2 (full tunnel); Ente, ntfy (UnifiedPush +
                               agents/digest), Obsidian HTTPS Git, Miniflux Fever/GReader,
                               Termux (secrets CLI + on-demand rclone crypt → -drive only)
```

**Trust zones**

| Zone | Who can reach it | How it's enforced |
|---|---|---|
| **Public** | Anyone | 6-rule SG allowlist, native `nftables`, Caddy public-path allowlist (`mail.`, `ntfy.` only) |
| **VPN** | WireGuard peers (`10.8.0.0/24`) | Absent from SG and public DNS. `nftables` accepts `wg0` only. Services bind `10.8.0.1`. Caddy `@vpn remote_ip` |
| **Host Loopback** | Local native services only | `127.0.0.1` and `/run/postgresql` sockets; systemd sandboxing (`<= 4.0`); tmpfs `/run/secrets` (`0400`) |
| **AWS control plane** | Admin's AWS identity | IAM; SSM Session Manager for break-glass; branch-locked GitHub OIDC deploy role |

---

## 4. AWS Infrastructure

All of this is defined in CDK (TypeScript). Stack props: `domainName`, `awsRegion` (**us-west-2**, D10), `sesRegion` (us-west-2), `replicaRegion` (us-east-2, D12), `alertEmail`, `vpnPeers`, `bedrockRegions`.

### 4.1 Networking — `NetworkingConstruct`

| Resource | Configuration | Rationale |
|---|---|---|
| VPC | Dedicated, `/24`, `maxAzs: 1`, one public subnet, `natGateways: 0` | No NAT charge; deterministic |
| S3 Gateway Endpoint | Attached to the public route table | Free; keeps S3 traffic on the AWS network |
| Elastic IP | `CfnEIP` + `CfnEIPAssociation`, `RemovalPolicy.RETAIN` | Survives instance replacement; anchors DNS and mail reputation |
| IPv6 | **Off in v1** | Avoids a half-configured dual stack |

### 4.2 Security group (public edge)

| Port | Proto | Source | Service |
|---|---|---|---|
| 25 | TCP | 0.0.0.0/0 | Inbound SMTP (Stalwart) |
| 443 | TCP | 0.0.0.0/0 | HTTPS (Caddy: `mail.` public JMAP/DAV & `ntfy.` only; wildcard DNS-01 cert) |
| 465, 587 | TCP | 0.0.0.0/0 | SMTP submission (Stalwart) |
| 993 | TCP | 0.0.0.0/0 | IMAPS (Stalwart) |
| 51820 | UDP | 0.0.0.0/0 | WireGuard |

Public TCP `22` and `80` are closed (`ADR-0021`). `soft-serve` SSH (`10.8.0.1:22`), host `sshd` (`10.8.0.1:2222`), Blocky (`10.8.0.1:53`), and all VPN-only web endpoints (`git.`, `rss.`, `photos-api.`, `atuin.`) are reachable strictly over WireGuard.
### 4.3 Compute — `ComputeConstruct`

| Setting | Value |
|---|---|
| Instance | `t4g.medium` (2 vCPU, 4 GiB, Graviton) |
| AMI | Private flake-built NixOS ARM64 AMI ID from `cdk/config.json` (placeholder `ami-0123456789abcdef0`; built in CI on manual dispatch) |
| Launch | `ec2.LaunchTemplate` with `requireImdsv2: true`, **`httpPutResponseHopLimit: 1`** (zero OCI containers) |
| Root volume | **30 GB** gp3, encrypted (`/nix` store + 10 bootable generations, weekly `nix.gc`) |
| Data volume | 40 GB gp3, encrypted, formatted once with label `srv` and mounted at `/srv`, `RemovalPolicy.RETAIN` |
| Credit spec | **`unlimited`**, with a `CPUSurplusCreditsCharged` alarm [D5] |
| UserData | Empty or constant (`virtualisation.amazon-init.enable = false` inside the AMI) |
| Detailed monitoring | Off (basic 5-min metrics are enough) |

### 4.4 Object storage — `StorageConstruct`

All buckets: `BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`, `enforceSSL: true`, **`versioned: true`**, `RemovalPolicy.RETAIN`.

| Bucket | Purpose | Lifecycle | CORS |
|---|---|---|---|
| `<bucket-prefix>-ente-photos` | Ente API object store | Noncurrent versions expire after 30 days; abort incomplete multipart after 7 days | Web CORS removed (`ADR-0021`); conditional narrow rule only if Phase 4 verifies Electron desktop needs it |
| `<bucket-prefix>-mail-blobs` | Stalwart blob store: message bodies and attachments [D9] | Noncurrent versions expire after 30 days; abort incomplete multipart after 7 days | — |
| `<bucket-prefix>-ec2-backups` | `rustic`/`restic` repository | Noncurrent versions expire after 30 days; **no Glacier IR transition** | — |
| `<bucket-prefix>-drive` | Client-encrypted `rclone crypt` docs & media (direct from devices; zero EC2 access, ADR-0019) | Day-0 transition to `INTELLIGENT_TIERING`; noncurrent versions expire after 30 days; abort incomplete multipart after 7 days | — |
| `<bucket-prefix>-archive` | Client-encrypted `rclone crypt` cold archives (`DEEP_ARCHIVE`, Object Lock governance 1y, zero EC2/phone access, ADR-0019) | Noncurrent versions expire after retention ends (366 days); abort incomplete multipart after 7 days | — |
| `<bucket-prefix>-ente-photos-replica` (**us-east-2**) | Cross-region replica of `ente-photos` [D12] | Noncurrent versions expire after 90 days | — |
| `<bucket-prefix>-drive-replica` (**us-east-2**) | Cross-region replica of `drive` stored as `INTELLIGENT_TIERING` (ADR-0019) | Noncurrent versions expire after 90 days | — |

**Cross-region replication [D12, ADR-0019]:** a second CDK stack in `replicaRegion` (`us-east-2`) owns both replica buckets (`ente-photos-replica` and `drive-replica`). S3 replicates with dedicated service roles (`s3.amazonaws.com`), never the instance role or device permission sets (which have **no access** to either replica). Delete-marker replication is **off**, so deletes on the primary never reach the replicas.

### 4.5 IAM — instance role `EC2-VixygreyServer-Role` and Device Permission Sets

| Statement | Actions | Resources |
|---|---|---|
| S3 object R/W | `s3:GetObject`, `PutObject`, `DeleteObject`, `AbortMultipartUpload` | `arn:aws:s3:::<bucket>/*` for `ente-photos`, `mail-blobs`, `ec2-backups` only (zero access to `drive`, `drive-replica`, `archive`, or `ente-photos-replica`) |
| S3 bucket list | `s3:ListBucket`, `ListBucketMultipartUploads`, `GetBucketLocation` | those three server-accessed bucket ARNs |
| **Explicit deny** | `s3:DeleteObjectVersion`, `PutBucketVersioning`, `PutLifecycleConfiguration`, `PutBucketPolicy`, `DeleteBucket` | those three server-accessed buckets |
| Nix binary cache | `s3:GetObject`, `s3:ListBucket` | `<bucket-prefix>-nix-cache` (read-only pull for `Selfhost-Switch`) |
| Secrets | `ssm:GetParameter(s)`, `GetParametersByPath`, `kms:Decrypt` (aws/ssm) | `arn:aws:ssm:<region>:<acct>:parameter/vixygrey-server` and `parameter/vixygrey-server/*` |
| ACME DNS-01 [D2, ADR-0021] | `route53:ChangeResourceRecordSets` limited by `_acme-challenge.*` and `TXT`; plus `route53:GetChange`, `ListResourceRecordSets` | the hosted zone (shared by Stalwart and Caddy wildcard `*.<domain>`) |
| Telemetry & weekly digest | `cloudwatch:PutMetricData` (`VixygreyServer`); read-only `ce:GetCostAndUsage`, `ce:GetCostForecast`, `cloudwatch:GetMetricData`, `cloudwatch:DescribeAlarms` | `*` |
| Break-glass | `AmazonSSMManagedInstanceCore` (managed) | — |
| ~~Bedrock / Drive / Archive~~ | **Not on instance role.** Granted to desktop/phone identities via IAM Identity Center (`BedrockInvoke`, `DriveSync`, `ArchiveWrite`) | — |

**Scoped IAM users (documented exceptions)**

| User | Permission | Secret location |
|---|---|---|
| `ses-smtp-relay` | `ses:SendRawEmail` on the `<domain>` identity | `/vixygrey-server/stalwart/ses_smtp_{user,password}` |
| `ente-s3` *(only if museum can't use the instance profile, D3)* | S3 R/W on `<bucket-prefix>-ente-photos` only | `/vixygrey-server/ente/s3_{key,secret}` |
| `stalwart-acme` *(only if Stalwart's Route 53 provider can't use the instance profile, D2)* | The ACME DNS-01 statement above | `/vixygrey-server/stalwart/acme_{key,secret}` |
| `stalwart-s3` *(only if Stalwart's S3 store can't use the instance profile, D9)* | S3 R/W on `<bucket-prefix>-mail-blobs` only | `/vixygrey-server/stalwart/s3_{key,secret}` |
| `phone-drive` *(documented mobile fallback only if Termux SSO device-code login proves unworkable, ADR-0019)* | `DriveSync` policy on `<bucket-prefix>-drive` only (no archive or replica access) | Phone's secret manager entry (rotated every 90 days; never in SSM) |

### 4.6 DNS & email identity — `DnsMailConstruct`

The existing zone is found with `HostedZone.fromLookup` (the stack needs explicit `env`).

| Record | Type | Value |
|---|---|---|
| `mail`, `ntfy` *(plus optional HTTPS `autoconfig`)* | A | EIP *(public records only; `git`, `rss`, `photos-api`, `atuin` exist ONLY in Blocky per `ADR-0021`)* |
| `<domain>` | MX 10 | `mail.<domain>` |
| `<domain>` | TXT (SPF) | `v=spf1 include:amazonses.com -all` |
| `_dmarc` | TXT | `v=DMARC1; p=quarantine; rua=mailto:dmarc@<domain>; adkim=s; aspf=r` (start at `p=none` during warm-up) |
| SES Easy DKIM ×3 | CNAME | Auto-published by `ses.EmailIdentity` |
| `bounce` (MAIL FROM) | MX + TXT | Auto-published by `EmailIdentity({ mailFromDomain })`. Do not duplicate |
| `_caldavs._tcp`, `_carddavs._tcp` | SRV | `0 1 443 mail.<domain>` |
| `_imaps._tcp`, `_submissions._tcp` | SRV | `0 1 993 mail.<domain>` / `0 1 465 mail.<domain>` |
| `_mta-sts`, `mta-sts`, `_smtp._tls` | TXT / A | Optional HTTPS-only MTA-STS & TLS-RPT |

**SES:** the identity lives in `sesRegion` (same region as the SMTP endpoint Stalwart uses). Production access (leaving the sandbox) is a manual request.

### 4.7 Budgets, Route 53 health checks & monitoring — `BudgetsConstruct`, `MonitoringConstruct`

| Item | Threshold / Action |
|---|---|
| Monthly cost budget | Alerts at 80% actual and 100% forecast → `alertEmail` |
| Data-transfer-out usage budget | Alerts at 70 GB and 90 GB of the 100 GB/month free allowance (`UsageTypeGroup` internet egress) |
| Bedrock & Marketplace AI budget | Covers `AWS Marketplace` + `Amazon Bedrock` + AWS AI Cost Budget (`All models`) |
| `yozakura-status-check-system` | **EC2 recover** action + SNS |
| `yozakura-status-check-instance` | SNS |
| `yozakura-cpu-surplus-credits` | SNS [D5] |
| `yozakura-backup-heartbeat` | Custom metric `VixygreyServer/BackupSuccess`; alarm on **missing data** > 26 h |
| Route 53 public health checks (`VixygreyServerHealthStack` in `us-east-1`, `ADR-0021`) | HTTPS `mail.<domain>/healthz/live`, TCP `mail.<domain>:25`, HTTPS `ntfy.<domain>/v1/health` → `us-east-1` SNS |
---

## 5. Network & Access Model

### 5.1 WireGuard

| Peer | Address | Tunnel mode | DNS |
|---|---|---|---|
| Server | `10.8.0.1/24` | — | — |
| Phone (CalyxOS) | `10.8.0.2/32` | Full tunnel, with per-app exclusions for video streaming | `10.8.0.1` |
| Desktop | `10.8.0.3/32` | **Split** (`AllowedIPs = 10.8.0.0/24`) by default, plus a second full-tunnel profile for untrusted Wi-Fi [D1] | `10.8.0.1` |
| Spare / recovery | `10.8.0.4/32` | Pre-provisioned, stored offline | `10.8.0.1` |

- `net.ipv4.ip_forward=1`; native `nftables` masquerades `10.8.0.0/24` strictly on the uplink interface (`ens5`).
- Server and peer keys are generated **once**, stored in SSM, and materialized into `/run/secrets` (`0400`) on boot, never regenerated.
- AWS source/destination checking stays **on**, because masquerading makes VPN egress traffic look like it originates from the instance.

### 5.2 Host firewall (`nix/hosts/server/firewall.nix`, `inet yozakura`)

```
input  (policy drop)
  ct state established,related accept
  iif lo accept
  iif wg0 ip saddr 10.8.0.0/24 accept    # VPN peers: sshd :2222, soft-serve :22, Blocky :53, proxy :443
  iif ens5 udp dport 51820 accept
  iif ens5 tcp dport {25,443,465,587,993} accept   # NO public 22 or 80
  icmp essentials accept
forward (policy drop)
  ct state established,related accept
  iif wg0 oif ens5 ip saddr 10.8.0.0/24 accept     # VPN egress only
postrouting (nat)
  ip saddr 10.8.0.0/24 oif ens5 masquerade         # uplink-only; preserves 10.8.0.x to local proxy
```

Second layer: host `sshd` binds `10.8.0.1:2222`, `soft-serve` SSH binds `10.8.0.1:22`, and Blocky binds `10.8.0.1:53`.

### 5.3 Split-horizon DNS

| Resolver | `mail.` / `ntfy.` | `git.` / `rss.` / `photos-api.` / `atuin.` |
|---|---|---|
| Public (Route 53) | Elastic IP | **NXDOMAIN** (no public record) |
| Blocky on `10.8.0.1` (VPN clients) | **`10.8.0.1`** | **`10.8.0.1`** |

Blocky `customDNS` is generated from the same canonical hostname list tagged `public` or `vpn` used by CDK. Upstream is DoH (Quad9 primary, Cloudflare secondary) with StevenBlack + OISD blocklists. When the VPN is down, VPN-only clients fail cleanly and retry without public fallback.

### 5.4 Reverse proxy routing & wildcard DNS-01 policy

Caddy listens strictly on `:443/tcp` (`httpPort = null`), obtains a **wildcard `*.<domain>` certificate** via Route 53 DNS-01 (so Certificate Transparency logs never reveal internal service names), serves Dracula-Sakura static HTML error pages (`403`, `404`, `502`, maintenance), and enforces:
- **Public hosts:** `mail.<domain>` allows only `/.well-known/*`, `/jmap*`, `/dav/*`, `/auth/*` off-VPN (with `301` CalDAV/CardDAV redirects) and gates admin routes to `10.8.0.0/24`; `ntfy.<domain>` is public for UnifiedPush and token-authenticated notifications.
- **VPN-only hosts (`git.`, `rss.`, `photos-api.`, `atuin.`):** require `remote_ip 10.8.0.0/24`, returning `404` for any non-VPN client (ignoring spoofed `X-Forwarded-For`).

---

## 6. Service Catalog

All 9 host services run as **native NixOS modules** (`nixos-26.11`, zero OCI containers) hardened with systemd sandboxing (`ProtectSystem=strict`, `PrivateTmp=true`, `NoNewPrivileges=true`, exposure `<= 4.0`, `NFR-SEC-007`) and `MemoryMax=` limits totalling **~1.3 GB**. See [`specs/design.md` §4](./specs/design.md) for the normative module matrix.

| Service | NixOS Module | `MemoryMax` | Exposure / bind | Persistent data (`/srv`) | Backup method |
|---|---|---|---|---|---|
| Reverse proxy | `services.caddy` *(Ferron deferred)* | 64 MB | `:443/tcp` only (`*.<domain>` DNS-01) | `/srv/caddy` | reproducible from flake |
| Stalwart 1.x | `services.stalwart` *(1.x overlay)* | 384 MB | Public `mail.` (`25/443/465/587/993`); VPN admin | `/srv/stalwart` + S3 `mail-blobs` | Online RocksDB checkpoint; blobs versioned in S3 |
| Git hosting | `services.soft-serve` | 64 MB | **VPN only:** `10.8.0.1:22` SSH + `git.` HTTPS | `/srv/soft-serve` | `sqlite3 .backup` + repos (**critical**: secrets, vault, `chezmoi`) |
| ntfy | `services.ntfy-sh` | 48 MB | Public `ntfy.`; loopback `127.0.0.1:2586` | `/srv/ntfy` | `sqlite3 .backup` |
| Blocky DNS | `services.blocky` | 160 MB | **VPN only:** `10.8.0.1:53` tcp/udp | — | reproducible from flake |
| Ente API | `services.ente` (`museum` only) | 192 MB | **VPN only:** `photos-api.` | S3 `ente-photos` + PostgreSQL | S3 versioned + `us-east-2` replica + `pg_dumpall` |
| PostgreSQL | `services.postgresql` (`16`) | 256 MB | Local `/run/postgresql` socket | `/srv/postgresql` | `pg_dumpall \| zstd` (Ente + Miniflux + Atuin) |
| Miniflux | `services.miniflux` | 64 MB | **VPN only:** `rss.` | PostgreSQL (`miniflux`) | `pg_dumpall` |
| Atuin | `services.atuin` | 64 MB | **VPN only:** `atuin.` | PostgreSQL (`atuin`) | `pg_dumpall` |

### 6.1 Service notes

- **Stalwart 1.x:** DNS-01 ACME for `mail.<domain>` [D2], S3 blob store `<bucket-prefix>-mail-blobs` [D9], SES `:587` relay with Easy DKIM, Auto-ban, and CalDAV **VTODO task lists** (`ADR-0021`).
- **`soft-serve`:** Holds private repos, the secret manager's ciphertext repo (§6.2), the Obsidian vault (including bookmarks), and `chezmoi` dotfiles. Per-device users scoped strictly to required repos; flake-managed `pre-receive` hook blocks non-FF pushes and branch deletion; 🌸 welcome README.
- **Ente API:** Mobile and desktop apps point at `https://photos-api.<domain>` over VPN; web apps (`photos.`, `albums.`) dropped (`ADR-0021`).
- **Miniflux:** Native API for desktop, Fever/Google Reader APIs for phone, Dracula-Sakura CSS applied idempotently via API on switch.
- **Atuin:** E2E encrypted shell history sync over VPN; `openRegistration = false` after signup; encryption key in offline escrow.
- **ntfy:** `deny-all` default via `services.ntfy-sh.environmentFile = "/run/secrets/ntfy.env"` (zero tokens in `/nix/store`), `*:up*:write-only` for UnifiedPush, `server` (`alerts` & `digest`), and `desktop` (revocable write-only token on `agents` & `alerts`; 🌸 done, ❓ needs input, 🦇 failed).

### 6.2 Secrets, Obsidian vault & `chezmoi` on `soft-serve`

Passwords and secrets come from your own client-encrypted secret manager, synced over VPN through `soft-serve` alongside the Obsidian vault and `chezmoi` dotfiles:

| Concern | Design |
|---|---|
| What the server holds | Ciphertext only for the secrets repo; private repos for Obsidian vault and `chezmoi` |
| Transport | **VPN-only** Git over SSH (`git@git.<domain>:<repo>.git`, `10.8.0.1:22`) and token-authenticated HTTPS Git (`https://git.<domain>`) for mobile Obsidian (`ADR-0021` supersedes `D14`) |
| Access control | One `soft-serve` user per device added as collaborator only on needed repos (phone gets secrets + vault, not `chezmoi`) |
| Integrity | CI-tested server-side `pre-receive` hook rejects force-pushes and default-branch deletion on secrets, vault, and `chezmoi` |
| Durability | Every device clone is a full replica; `/srv/soft-serve` is backed up nightly via `rustic`; optional allowlisted `post-receive` mirror to GitHub (off by default) |
| Phone | Termux running your secret manager's CLI over WireGuard (`ADR-0013`) |

### 6.3 Systemd startup order

```
selfhost-secrets.service (yozakura secrets → tmpfs /run/secrets)
  ├──► wireguard-wg0 ──► blocky, sshd (10.8.0.1:2222), soft-serve (10.8.0.1:22)
  ├──► postgresql ──► ente-museum, miniflux, atuin
  ├──► stalwart, ntfy-sh
  └──► caddy (starts after upstreams; serves :443/tcp wildcard DNS-01)
```

---

## 7. Mail Architecture

```
Inbound:   Internet MTA ──25──► Stalwart ──► mailbox (RocksDB)
Clients:   IMAPS 993 / Submission 465,587 / JMAP + CalDAV + CardDAV via Caddy 443
Outbound:  Client ─► Stalwart (submission, auth) ─► SES SMTP :587 ─► Internet
App mail:  Ente ─► stalwart:587 (internal `ente@` creds) ─► SES
```

| Concern | Decision |
|---|---|
| Deliverability | SES does the sending. SPF includes `amazonses.com`. DKIM uses SES Easy DKIM. MAIL FROM is `bounce.<domain>`, which gives SPF alignment |
| Port 25 egress | Not needed. AWS's default outbound-25 throttle doesn't apply |
| rDNS/PTR for EIP | Optional, because SES does the sending. Request `mail.<domain>` anyway for hygiene |
| SES sandbox | Manual production-access request (runbook) |
| Spam filtering | Stalwart built-in (spam filter, DNSBLs, greylisting as you prefer) |
| Bounces/complaints | Optional SES configuration set → SNS → email to `alertEmail` |
| Push to phone | IMAP IDLE in the phone's mail client. UnifiedPush for mail is unverified |

---

## 8. Identity, Credentials & Secrets

### 8.1 Credential inventory

| Secret | Generated | Stored | Consumed by |
|---|---|---|---|
| WireGuard server private key | Once (`scripts/gen-wireguard.sh`) | SSM `/vixygrey-server/wireguard/*` | `yozakura secrets` → `/run/secrets/wg-server-private-key` |
| WireGuard peer keys | Once | `.secrets/clients/` + secret manager | clients |
| `rustic`/`restic` repository password | Once | SSM `/vixygrey-server/restic/password` **+ offline escrow** | `backup.nix` (`/run/secrets/restic-password`) |
| SES SMTP user/password | IAM user + SigV4 derivation | SSM | Stalwart |
| Ente `key.encryption`, `key.hash`, `jwt.secret`, DB & SMTP | Once | SSM | `services.ente` |
| Miniflux admin credentials | Once | SSM | `services.miniflux` (`adminCredentialsFile`) |
| `ntfy` admin/server hashes & `server`/`agents` tokens | Once | SSM (desktop `agents` plaintext in secret manager only) | `services.ntfy-sh`, `yozakura` |
| `soft-serve` admin pubkey & SSH host Ed25519 key | Once | SSM | `services.soft-serve`, `services.openssh` |
| Client-only keys (`drive-crypt`, `archive-crypt`, **Atuin** key) | On devices | Secret manager **+ offline escrow** (never in SSM or on host) | Desktop / phone clients |

### 8.2 Rules

1. No secret (and no `sops-nix`/`agenix` ciphertext) appears in CDK source, Nix files, or Git history.
2. `yozakura secrets` writes runtime secrets strictly onto **tmpfs** `/run/secrets/` (`0400`, owned by the consuming pinned UID); zero secret values enter world-readable `/nix/store`.
3. Rotation: SES SMTP and optional fallback IAM-user keys yearly (90 days for optional `phone-drive`).
4. **Offline escrow:** Keep the `rustic`/`restic` password, `drive-crypt` & `archive-crypt` keys, and the **Atuin** encryption key in the secret manager *and* in an offline physical/hardware escrow (`docs/runbooks/crypt-key-escrow.md`).

### 8.3 Human identities

| Human | Identity | Scope |
|---|---|---|
| Admin (AWS) | IAM Identity Center user, MFA | CDK deploy, SSM break-glass |
| Admin (desktop) | Identity Center permission sets `BedrockInvoke`, `DriveSync`, `ArchiveWrite` | Direct HTTPS to Bedrock and S3 (`-drive`, `-archive`) |
| App accounts | Per-app local accounts (`soft-serve` per-device users, Stalwart, Miniflux, Atuin, Ente) | — |

---

## 9. Data Placement & Storage

| Data | Primary location | Copies | Durability notes |
|---|---|---|---|
| Photos/videos | S3 `ente-photos` (E2EE ciphertext) | S3 versioning + **replica in us-east-2** [D12] | Ciphertext is useless without user keys |
| Mail bodies | S3 `mail-blobs` | S3 versioning (30 days of noncurrent) | [D9] |
| Mail index | EBS `/srv/stalwart` | `rustic` daily (Stalwart online checkpoint) | Zero-downtime online checkpoint |
| Git repos (secrets, Obsidian vault, `chezmoi`, private) | EBS `/srv/soft-serve` | Every device clone + `rustic` daily + optional GitHub mirror | Highest priority |
| Shared PostgreSQL (Ente, Miniflux, Atuin) | EBS `/srv/postgresql` | `rustic` daily (`pg_dumpall \| zstd`) | Upgraded together on major PG bumps |
| `ntfy` DB | EBS `/srv/ntfy` | `rustic` daily (`sqlite3 .backup`) | |
| Documents & media (`drive-crypt`) | S3 `<bucket-prefix>-drive` (`INTELLIGENT_TIERING`) + desktop local docs | `us-east-2` `<bucket-prefix>-drive-replica` (delete-marker replication off) | Zero-knowledge `rclone crypt`; desktop `bisync` for `docs/`; on-demand mount/copy for `media/`; offline key escrow required |
| Cold archives (`archive-crypt`) | S3 `<bucket-prefix>-archive` (`DEEP_ARCHIVE`) | Multi-AZ S3 durability (no CRR by default) | S3 Object Lock governance (1 year); hours to restore; offline key escrow required |
| Host config | Git (this repo flake) + signed closures in `<bucket-prefix>-nix-cache` | — | Reproducible from `flake.lock` |
| Secrets | SSM Parameter Store | Offline escrow for `rustic`/`restic`, `drive-crypt`, `archive-crypt`, and Atuin keys | Client keys never stored in SSM or on `yozakura` |

**Growth watchlist:** `/srv` usage (alarm at 75%), Stalwart store size, `/nix/store` size (weekly `nix.gc` + reported in `yozakura digest`).
---

## 10. Backup & Disaster Recovery

### 10.1 Objectives

| Metric | Target |
|---|---|
| RPO (EBS-resident data) | 24 h (daily `rustic` backup) |
| RPO (S3-resident data) | ≈ 0 for loss; 30 days for undoing deletions or overwrites |
| RTO (full host loss) | ≤ 2 h hands-on |

### 10.2 Layers

1. **`rustic` → S3** (daily, 03:15 UTC, in `nix/hosts/server/backup.nix`, with weekly independent `restic check`): application-consistent dumps plus `/srv` (excluding live DB files). OS and service configs come from the Git flake and do not need backing up.
2. **S3 versioning** on all buckets, with the instance denied version purge.
3. **EBS snapshots** via Data Lifecycle Manager (daily, keep 7) for fast whole-volume rollback.
4. **Clients as replicas:** Git clones (including the secrets repo) and desktop local documents (`rclone bisync`).

### 10.3 Backup job — `nix/hosts/server/backup.nix`

```
1. Pre-dump (to /srv/_dumps, then fsync):
   - sqlite3 .backup for active SQLite services
   - pg_dumpall | zstd for PostgreSQL
   - Stalwart 1.x built-in online RocksDB checkpoint backup (zero downtime)
2. rustic -P /etc/rustic/vixygrey-server.toml backup   (password from tmpfs /run/secrets; backs up /srv)
3. rustic -P /etc/rustic/vixygrey-server.toml forget   (prune = true; keep 7 daily / 4 weekly / 6 monthly)
4. restic check --read-data-subset=5%                  (weekly independent second-implementation check)
5. On success: publish CloudWatch BackupSuccess = 1; notify loopback ntfy (priority low)
   On failure: notify loopback ntfy (priority high); missing heartbeat triggers CloudWatch alarm
```

Repository: `${bucketPrefix}-ec2-backups` (S3 Standard, IMDSv2 instance profile). Scheduled by tool-neutral `backup.service` / `backup.timer` (`OnCalendar=*-*-* 03:15:00 UTC`, `Persistent=true`, `systemd-inhibit --what=shutdown`).

### 10.4 Bare-metal restore (outline; full procedure goes in `docs/runbooks/restore.md`)

1. `cdk deploy` (or replace the instance from the private NixOS AMI). The EIP, buckets, data volume (if retained) and SSM parameters survive.
2. On boot, `selfhost-secrets.service` fetches WireGuard keys and secrets from SSM into `/run/secrets` (`0400`), bringing up `wg0` with the original keys so clients reconnect with no changes.
3. Stop stateful services; restore `/srv` using `rustic restore` or `restic restore` (pinned UIDs/GIDs in `users.nix` preserve ownership automatically).
4. Load dumps: copy SQLite backups into place; `psql < dumpall`; restore Stalwart checkpoint.
5. Start services; run `scripts/verify.sh`.
6. Confirm mail flow, push, sync, and a photo upload end to end.

**Test cadence:** mandatory go-live restore drill before production cutover, then quarterly into a throwaway instance alternating between `rustic` and `restic`.
---

## 11. Updates & Patching

| Layer | Mechanism | Policy |
|---|---|---|
| NixOS packages & services | Scheduled weekly `flake.lock` PR + CI (`nix.yml`) | `system.autoUpgrade` is **off**; CI builds on ARM64, signs into `<bucket-prefix>-nix-cache`, and triggers `Selfhost-Switch`; urgent advisories open an immediate PR |
| Kernel updates | `Selfhost-Switch` kernel-diff check | Schedules reboot in the `05:30 UTC` post-backup window only when booted kernel != current kernel |
| Rollback | SSM Run Command (`docs/runbooks/rollback.md`) | Switches back to prior profile generation (`configurationLimit = 10`) with zero rebuild |
| Remaining OCI containers (if any) | Renovate PRs (`ADR-0017`) | Exact version + `@sha256:` digest pins; loopback-only |
| Major NixOS release | Manual `flake.nix` branch bump PR | Update `nixos-26.11` -> next stable branch, verify in staging, merge -> `Selfhost-Switch` |
| CDK / Node / Actions deps | Renovate PRs | Weekly/monthly |
---
## 12. Monitoring & Alerting

| Signal | Source | Destination |
|---|---|---|
| Host/system impairment | CloudWatch `yozakura-*` status checks | SNS → email; auto-recover |
| Public endpoint outage | Route 53 health checks (`mail./healthz/live`, `mail.:25`, `ntfy./v1/health` in `VixygreyServerHealthStack` `us-east-1`) | CloudWatch alarm → `us-east-1` SNS → email |
| Backup success | Custom metric `VixygreyServer/BackupSuccess` + ntfy | CloudWatch alarm on missing data > 26 h; ntfy `alerts` |
| Service failure | systemd `OnFailure=notify-ntfy@%n.service` | ntfy `alerts` (🦇 `bat`) |
| Disk usage > 75% | `disk-check.timer` | ntfy `alerts` + CloudWatch metric |
| Cert expiry < 14 days | `cert-check.timer` (wildcard `*.<domain>` + Stalwart `:993`) | ntfy `alerts` + `yozakura digest` |
| Weekly health & cost digest | `yozakura digest` (Sunday evening UTC) | ntfy `digest` (🌸 `cherry_blossom`, Markdown) |
| Agent run notifications | Desktop harness → ntfy `agents` (write-only token) | Phone ntfy (🌸 done, ❓ input, 🦇 failed) |
| Cost / egress / Bedrock | AWS Budgets + AWS AI Cost Budget | email / SNS |
| Mail bounce/complaint rate | SES configuration set → SNS | email |

Rule of thumb: anything that can take the host or public endpoints down alerts **through AWS**; routine app signals, agent pushes, and weekly digests flow through ntfy.

---

## 13. Client Ecosystem

### 13.1 Desktop (Linux/macOS)

Client choice is personal and isn't prescribed here [D11]. Any client that speaks these protocols works.

| Function | Protocol | Endpoint |
|---|---|---|
| VPN | WireGuard (split tunnel + full-tunnel profile) | peer `10.8.0.3` (`yozakura`) |
| Mail | JMAP (or IMAP 993 + submission 465/587) | `https://mail.<domain>/.well-known/jmap` |
| Calendar / contacts / tasks | CalDAV (events + **VTODO tasks**) / CardDAV | `https://mail.<domain>` (SRV and `/.well-known` discovery) |
| Drive (documents & media) | `rclone crypt` direct to S3 (`DriveSync` SSO profile) | `s3://<bucket-prefix>-drive` (`docs/` via scheduled `bisync`; `media/` via `mount` / `copy`) |
| Cold archives | `rclone crypt` direct to S3 (`ArchiveWrite` SSO profile) | `s3://<bucket-prefix>-archive` (`DEEP_ARCHIVE`, Object Lock) |
| Git (secrets, Obsidian vault, `chezmoi`, private) | **VPN-only** Git over SSH (`10.8.0.1:22`, per-device user) | `git@git.<domain>:<repo>.git` |
| Photos | **VPN-only** Ente desktop app | `https://photos-api.<domain>` |
| RSS | **VPN-only** Miniflux native API | `https://rss.<domain>` |
| Shell history | **VPN-only** Atuin E2EE sync | `https://atuin.<domain>` |
| Notifications & agents | ntfy HTTP/WebSocket (`agents` write-only desktop token) | `https://ntfy.<domain>` |
| AI coding/specs | Bedrock with IAM Identity Center credentials (§14) | Bedrock in `bedrockRegions` |

### 13.2 Mobile (CalyxOS)

Apps are named only where the server depends on them [D11].

| Function | App / protocol | Notes |
|---|---|---|
| VPN + DNS | **WireGuard** app (full tunnel) | DNS `10.8.0.1`; required for Git/Ente/Miniflux; per-app exclusions for video streaming |
| Push & agent alerts | **ntfy** app as UnifiedPush distributor | `up*` write ACL; subscribes to `alerts`, `digest`, and `agents` |
| Photos | **Ente Photos** app (VPN-only) | Custom server `https://photos-api.<domain>` |
| Passwords / secrets | **Termux** + your secret manager's CLI over VPN [D13] | Dedicated phone `soft-serve` user (secrets + vault only) |
| Notes / bookmarks | **Obsidian** mobile Git plugin over VPN | Token-authenticated HTTPS Git (`https://git.<domain>`) |
| Drive (on demand) | **Termux** + `rclone` (`drive-crypt`) | IAM Identity Center device-code login (`DriveSync`), or documented `phone-drive` fallback; no archive access |
| Mail | IMAP / SMTP submission | IMAP IDLE for push |
| Calendar / contacts / tasks | CalDAV (incl. VTODO) / CardDAV | Periodic sync unless WebDAV-Push is verified |
| RSS | Fever or Google Reader API (Miniflux, VPN-only) | `https://rss.<domain>` |
Upstream note: CalyxOS has been releasing again since mid-2026 after a long pause. GrapheneOS (on Pixel) is the fallback if that changes; nothing server-side depends on the phone OS.

---

## 14. AI / Bedrock Integration

| Aspect | Decision |
|---|---|
| Where inference is called from | **The desktop** harness, directly to Bedrock |
| Desktop auth | IAM Identity Center → `aws sso login --profile bedrock`, short-lived creds |
| Permission set | `bedrock:InvokeModel`, `InvokeModelWithResponseStream` (+ `Converse*` if the harness uses the Converse API) on the inference-profile ARNs **and** the underlying foundation-model ARNs in each destination region |
| Model routing | Default model for routine work; a frontier model for architecture and spec work. Confirm exact IDs with `aws bedrock list-inference-profiles` |
| One-time setup | Anthropic first-use form in the Bedrock console; enable model access per region |
| Cost control | A separate AWS Budget filtered to Bedrock; per-profile CloudWatch usage metrics |
| Server-side AI | None in v1. If added later, it would be a VPN-only gateway on the host, sized against the memory budget |

---

## 15. Capacity & Cost

### 15.1 Memory plan (4 GiB)

| Consumer | Budget |
|---|---|
| Kernel, systemd, sshd, WireGuard, journald | ~350 MB |
| 9 native NixOS services (sum of `MemoryMax=` caps, §6) | **~1.3 GB** |
| Page cache / headroom (on 4 GiB `t4g.medium`) | ~2.3 GB |
| Swap safety net | 2 GB |

Phase 5 (`T5.7`) runs a 7-day sizing measurement: if peak usage leaves at least `40%` headroom on `2 GB`, `ADR-0021` records the option to move down to `t4g.small`; otherwise stay on `t4g.medium`.

### 15.2 Indicative monthly cost (us-west-2 on-demand list prices; verify in the AWS Pricing Calculator)

| Item | Approx. USD/mo |
|---|---|
| t4g.medium on-demand (730 h) *(or ~$12.25 if downsized to t4g.small)* | ~24.50 |
| Public IPv4 (EIP, attached) | ~3.65 |
| EBS gp3 70 GB (root 30 + data 40) | ~5.60 |
| EBS snapshots (incremental, DLM) | ~1–3 |
| S3 Standard (photos + mail blobs + backups + nix-cache) | ~3.90 |
| S3 Intelligent-Tiering (`-drive` + `us-east-2` `-drive-replica` + replication transfer) | ~2× drive storage + ~$0.02/GB replicated |
| S3 Glacier Deep Archive (`-archive`, 180-day min, retrieval fees when thawed) | ~$1/TB/mo |
| Photo replica in us-east-2 (e.g. 150 GB) + replication transfer | ~3.50 + ~$0.02/GB replicated |
| CPU surplus credits (unlimited mode, D5) | 0 normally; alarmed |
| S3 requests & SES (low volume) | <1 |
| Route 53 hosted zone + 3 health checks | ~2.00 |
| Data transfer out (incl. direct S3 video streaming) | 0 within the 100 GB/mo free allowance (watched by egress budget) |
| CloudWatch alarms | ~0.80 |
| **Baseline** | **≈ $46–54** + Bedrock usage |
Levers: a 1-year Compute Savings Plan (~33% off compute) or downsizing to `t4g.small` if the Phase 5 7-day check confirms >= 40% headroom.

---

## 16. Repository Layout & Deliverables

```
.
├── README.md
├── OVERVIEW.md                  ← this document
├── AGENTS.md
├── flake.nix / flake.lock       ← NixOS host flake (nixos-26.11 + vixygrey-linux-setup palette)
├── nix/
│   ├── hosts/server/
│   │   ├── default.nix          (hostname = yozakura, nix.gc, boot generation limit = 10)
│   │   ├── hardware-ec2.nix     (amazon-image, amazon-init=false, /srv label mount, 2G swap)
│   │   ├── users.nix            (pinned static UIDs/GIDs + Home Manager Dracula-Sakura admin shell)
│   │   ├── firewall.nix         (declarative 6-port networking.nftables)
│   │   ├── wireguard.nix        (wg0 10.8.0.1/24)
│   │   ├── secrets.nix          (selfhost-secrets.service calling yozakura secrets → tmpfs /run/secrets)
│   │   ├── theme.nix            (Dracula-Sakura generator from linux-setup theme/palette.json)
│   │   ├── backup.nix           (rustic nightly backup + weekly restic check)
│   │   ├── digest.nix           (weekly yozakura digest timer + yozakura motd login banner)
│   │   └── services/*.nix       (blocky, caddy, soft-serve, stalwart, ntfy, postgresql, ente, miniflux, atuin)
│   ├── pkgs/                    (documented overrides: Stalwart 1.x, yozakura)
│   └── lib/                     (shared tagged hostnames, unique port registry ports.nix, hardening preset, palette helpers)
├── agent/                       ← Rust host crate `yozakura` (secrets, digest, motd; aarch64-musl, rustls-only)
├── cdk/
│   ├── bin/app.ts
│   ├── lib/
│   │   ├── selfhost-stack.ts    (us-west-2 primary stack)
│   │   ├── replica-stack.ts     (us-east-2 photo & drive replica buckets)
│   │   ├── health-stack.ts      (us-east-1 Route 53 health checks, CloudWatch alarms & SNS)
│   │   ├── constructs/
│   │   │   ├── networking.ts    (VPC, 6-port SG, EIP, S3 gateway endpoint)
│   │   │   ├── storage.ts       (5 primary buckets, versioning, Intelligent-Tiering, Object Lock, CRR)
│   │   │   ├── nix-cache.ts     (<bucket-prefix>-nix-cache bucket, 90d lifecycle)
│   │   │   ├── deploy.ts        (GitHub OIDC deploy & AMI roles, Selfhost-Switch SSM document)
│   │   │   ├── compute.ts       (launch template w/ custom AMI, 30 GB root, instance role + digest IAM, /srv)
│   │   │   ├── dns-mail.ts      (public-only mail/ntfy A records, mail DNS, SES identity, MAIL FROM)
│   │   │   ├── secrets.ts       (SSM parameter paths, IAM users for SES/fallbacks)
│   │   │   ├── sso-device-access.ts (IAM Identity Center BedrockInvoke, DriveSync, ArchiveWrite)
│   │   │   ├── monitoring.ts    (yozakura-* alarms, 3 Route 53 health checks, SNS, DLM)
│   │   │   └── budgets.ts
│   │   └── props.ts             (typed stack props)
│   ├── cdk.json
│   ├── package.json
│   └── tsconfig.json
├── .github/workflows/
│   ├── ci.yml                   (privacy, commits, Rust yozakura, CDK, markdown)
│   ├── nix.yml                  (nix fmt/statix/deadnix/flake check + soft-serve hook test + ARM64 deploy)
│   ├── ami.yml                  (manual-dispatch flake AMI build + VM Import + RegisterImage)
│   └── flake-update.yml         (weekly scheduled flake.lock bump PR)
├── clients/
│   ├── desktop/                 (protocol reference, WG profiles, SSO policies, rclone crypt + bisync, ntfy agents)
│   └── mobile/                  (WireGuard, ntfy, Ente, Obsidian HTTPS Git, Miniflux, Termux secrets + rclone)
├── scripts/
│   ├── gen-wireguard.sh
│   ├── seed-secrets.sh          (writes SSM SecureStrings)
│   ├── check-privacy.sh
│   └── verify.sh                (6-port nmap, DNS split, TLS, systemd-analyze security, health checks)
├── specs/
│   └── adr/                     (ADR-0001 through ADR-0021)
└── docs/
    └── runbooks/
        ├── deploy.md            (first deploy: AMI → CDK → first Selfhost-Switch)
        ├── rollback.md          (generation rollback via SSM)
        ├── kernel-reboot.md     (scheduled kernel-diff reboot window)
        ├── replace-instance.md  (AMI rebuild + deliberate instance replacement)
        ├── cache-gc.md          (Nix S3 binary cache lifecycle & GC)
        ├── crypt-key-escrow.md  (rclone crypt + Atuin + rustic/restic key escrow & recovery)
        ├── archive-restore.md   (Glacier Deep Archive restore)
        ├── git-migration.md     (migrating Obsidian vault & chezmoi off GitHub onto soft-serve)
        ├── lost-device.md       (WG, soft-serve user, ntfy token, Atuin, Identity Center / phone-drive revocation)
        ├── ses-production.md
        ├── restore.md           (dual rustic/restic bare-metal restore)
        ├── upgrade-major.md     (NixOS release + shared PostgreSQL major upgrade)
        └── rotate-secrets.md
```

### Deliverables

1. CDK project (`cdk/`): VPC, 6-port SG, EIP, 5 primary + 2 replica S3 buckets, Nix binary cache bucket, GitHub OIDC deploy & AMI roles, `Selfhost-Switch` SSM document, public-only Route 53/SES, 3 Route 53 health checks, IAM Identity Center permission sets, `yozakura-*` alarms, and budgets.
2. NixOS flake (`flake.nix`, `nix/`) & Rust binary (`agent/` -> `yozakura`): declarative `yozakura` EC2 host, custom ARM64 AMI, Dracula-Sakura theme from `vixygrey-linux-setup` `palette.json`, 9 native systemd-sandboxed services, `backup.nix`, `digest.nix`, and `motd`.
3. CI workflows (`.github/workflows/`): Nix lint/check/hook-test/build/sign/pull-deploy, manual AMI builder, weekly `flake.lock` updates, Rust `yozakura` checks, privacy/secret scanning, and CDK tests.
4. Runbooks and `scripts/verify.sh` covering the success criteria in §1.4.

---

## 17. Deployment Sequence

### 17.1 Prerequisites

- An AWS account with an Identity Center admin, plus `cdk bootstrap` for the target account/region.
- An existing Route 53 public hosted zone for `<domain>`.
- Node.js LTS, AWS CDK v2, AWS CLI v2, Nix (with flakes enabled), `wg`, `rclone`, `restic`.

### 17.2 First deploy (`docs/runbooks/deploy.md`)

```
1. scripts/gen-wireguard.sh            # server + peer keys into .secrets/
2. scripts/seed-secrets.sh             # writes /vixygrey-server/* SecureStrings
3. Trigger .github/workflows/ami.yml   # builds private ARM64 NixOS AMI from flake → record amiId in cdk/config.json
4. cd cdk && npx cdk deploy --all      # VPC, SG, EIP, buckets, nix-cache, OIDC roles, Selfhost-Switch, DNS, alarms, EC2
5. On boot:
     custom NixOS AMI boots with virtualisation.amazon-init.enable = false
     /srv EBS volume formatted once (label srv) if empty and mounted at /srv
     selfhost-secrets.service fetches /vixygrey-server/* → tmpfs /run/secrets (0400)
     wg0, native 6-port nftables, sshd (10.8.0.1:2222), soft-serve (10.8.0.1:22), Blocky, Caddy (wildcard DNS-01), and all 9 services start
6. Manual: one-time rustic/restic init, verify AWS AI Cost Budget, SES production access request,
           Anthropic model access in Bedrock, EIP rDNS request (optional)
7. App first-run: provision soft-serve per-device users & verify pre-receive hooks; create Atuin account & close registration;
           provision default Stalwart CalDAV task list; migrate Obsidian vault & chezmoi off GitHub
8. scripts/verify.sh + mandatory go-live restore, bisync & Deep Archive drills (T5.6) + 7-day sizing check (T5.7)
```

### 17.3 Host configuration change

Edit under `nix/` or `agent/`, open a PR (`nix flake check`, `statix`, `deadnix`, `nix fmt`, `soft-serve` hook test, and Cargo checks run in CI), and merge to `main`. `.github/workflows/nix.yml` builds the ARM64 closure, signs and pushes it to `<bucket-prefix>-nix-cache`, updates `/vixygrey-server/deploy/system-path`, and triggers `Selfhost-Switch` via SSM Run Command. No `cdk deploy` and no instance replacement.

### 17.4 Verification checklist

- [ ] `nmap -Pn -p- <EIP>` shows only 25, 443, 465, 587, 993 (TCP) and 51820 (UDP); TCP `22` and `80` are filtered
- [ ] Off-VPN: `mail.` admin and `git.`/`rss.`/`photos-api.`/`atuin.` return 404 (Dracula-Sakura page). On-VPN: they load
- [ ] `dig @10.8.0.1 git.<domain>` → `10.8.0.1`; `dig @1.1.1.1 git.<domain>` → `NXDOMAIN`; `dig @1.1.1.1 mail.<domain>` → EIP
- [ ] SPF, DKIM and DMARC all pass on a message to an external mailbox (check headers)
- [ ] Inbound mail arrives; IMAP/JMAP/CalDAV (incl. VTODO tasks)/CardDAV work
- [ ] Desktop `rclone bisync --resync` syncs `drive-crypt:docs` cleanly (and replicates to `us-east-2`), and a `DEEP_ARCHIVE` upload + `rclone backend restore` round-trip succeeds on `archive-crypt:`
- [ ] Ente mobile & desktop uploads succeed over VPN against `photos-api.`; replicate to `us-east-2`
- [ ] UnifiedPush via ntfy works; `agents` write-only token and weekly `yozakura digest` deliver cleanly
- [ ] A `rustic` backup succeeds; heartbeat metric is present; `restic snapshots` and `restic check` pass
- [ ] `systemd-analyze security` reports `<= 4.0` across all native services; Route 53 health checks report `Healthy`
- [ ] The go-live & quarterly restore drills complete inside the 2-hour RTO (alternating `rustic` / `restic`)

---

## 18. Decisions

Core D-list decisions settled 2026-12-10 (`ADR-0001` to `ADR-0014`, with `D7` and `D14` later superseded by `ADR-0021`). Post-D-list architecture records (`ADR-0015` to `ADR-0021`) cover the Git-synced secret manager, split-horizon DNS, Renovate digest pinning, Rust tooling, direct-to-S3 `rclone crypt` storage, the flake-defined NixOS host, and VPN-only service consolidation + Dracula-Sakura (`yozakura`) theme in [`specs/adr/`](./specs/adr/README.md).
| # | Decision | Outcome | Notes |
|---|---|---|---|
| D1 | Desktop tunnel mode | **Split tunnel** + a full-tunnel profile for untrusted Wi-Fi | Admin access works either way through split DNS. EC2 egress is a data-center IP that strict sites still challenge; see the home exit node in §18.1 |
| D2 | Stalwart TLS source | **Stalwart ACME, DNS-01 on Route 53** | IAM limited to `_acme-challenge` TXT records; dedicated IAM user only if the provider can't use the instance role |
| D3 | Ente S3 auth | **Try the instance role; fall back to a scoped IAM user** | Tested in Phase 4 |
| D4 | Bedrock access | **Desktop IAM Identity Center (SSO)** | No Bedrock permission on the server |
| D5 | CPU credit mode | **Unlimited + `CPUSurplusCreditsCharged` alarm** | Never throttles; surplus charges are alarmed |
| D6 | IPv6 | **Off for v1** | IPv6 security-group rules removed |
| D7 | Git SSH port *(superseded by ADR-0021)* | **VPN-only `10.8.0.1:22` (`soft-serve`)**; host `sshd` on `10.8.0.1:2222` | Public TCP `22` removed from SG and `nftables` |
| D8 | Separate data volume | **Yes**: 30 GB root + 40 GB `/srv` (mounted by label `srv`) | Data volume retained on instance replacement; pinned UIDs/GIDs in `users.nix` |
| D9 | Mail store | **S3 blob store from day one** | `<bucket-prefix>-mail-blobs`; index stays on `/srv/stalwart` |
| D10 | Region | **us-west-2 (Oregon)** | SES in us-west-2 too; confirm Bedrock model IDs with `list-inference-profiles` before building |
| D11 | Client apps in docs | **Don't name desktop apps**; name mobile apps only where the server depends on them | Docs describe protocols and endpoints |
| D12 | Photo & drive replication | **Cross-region replication from day one** to us-east-2 | Separate stack; S3 service roles; delete markers not replicated (`ADR-0012`, `ADR-0019`) |
| D13 | Secrets on the phone | **Termux + your CLI** (over WireGuard) | Dedicated phone `soft-serve` user |
| D14 | Secrets sync reachability *(superseded by ADR-0021)* | **VPN-only** via `soft-serve` | Per-device users, CI-tested `pre-receive` hook, ciphertext only |
### 18.1 Future add-ons

| Add-on | What it gives | Shape |
|---|---|---|
| **Home exit node** (from D1) | A residential egress IP when away from home, so strict sites stop challenging VPN traffic | An always-on box at home (Pi or router) joins WireGuard as a peer. EC2 stays the hub for services; internet-bound traffic from roaming devices is routed out through the home peer. Limited by home upload speed; gives no anonymity |
| MTA-STS / TLS-RPT | Enforced TLS for inbound mail | DNS records + policy file served by Stalwart |
| External CI runner | CI | Separate host (not `yozakura`) |
| IPv6 dual-stack | IPv6 reachability | Revisit D6 |

---

## 19. Risks & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Single host failure | Medium | High | Auto-recover alarm, `rustic`/`restic`, data volume retention, Route 53 health checks, quarterly restore drill |
| Compromised host destroys data | Low | Very high | Versioned buckets, deny version purge, zero EC2 access to drive/archive, Object Lock on archive, offline escrow |
| Bad update breaks a service | Medium | Medium | `system.autoUpgrade` off, weekly `flake.lock` PRs, 10-generation SSM rollback, `OnFailure` alerts |
| Mail deliverability issues | Medium | Medium | SES + DKIM/SPF/DMARC alignment, warm-up at `p=none`, bounce monitoring |
| Memory exhaustion (OOM) | Low | Medium | ~1.3 GB total caps across 9 native services, 2 GB swap, 7-day sizing gate (`t4g.small` option vs `t4g.medium`) |
| Egress overrun (VPN streaming, direct S3 video) | Medium | Low–Medium | Per-app VPN exclusions, `UsageTypeGroup` egress budget alerts |
| Lockout (VPN broken, SSH VPN-only) | Low | High | SSM Session Manager break-glass; spare WireGuard peer stored offline |
| Secrets/vault history rewritten or wiped by compromised device | Low | High | Per-device `soft-serve` users, CI-tested `pre-receive` hook, device clones as replicas, `rustic` |
| Lost client encryption keys (`rclone crypt`, Atuin, secrets) | Low | Very high | Offline physical/hardware escrow + secret manager (`docs/runbooks/crypt-key-escrow.md`) |
| Upstream project stalls | Medium | Low | Swappable clients; standard protocols (IMAP/JMAP/CalDAV/CardDAV/Git/Miniflux/Fever/GReader) |
| Secret sprawl | Medium | Medium | SSM single source, tmpfs `/run/secrets` (`0400`), zero secrets in `/nix/store`, rotation runbook |
| AWS IP reputation on VPN egress | High | Low | Expected; per-app exclusions; not used for anonymity |

---

## 20. Glossary

| Term | Meaning |
|---|---|
| **NixOS flake** | Reproducible, lockfile-pinned declarative system configuration (`flake.nix` / `flake.lock`) |
| **Selfhost-Switch** | Custom SSM Run Command document that realizes signed closures from S3 and activates NixOS generations |
| **IMDSv2** | Token-based EC2 instance metadata service; source of instance-profile credentials |
| **Split-horizon DNS** | Giving different answers to the same name depending on who asks (Blocky on VPN vs public Route 53) |
| **museum** | Ente's API server (deployed API-only over VPN) |
| **UnifiedPush** | Open push-notification standard; ntfy acts as the distributor on the phone |
| **JMAP / VTODO** | Modern JSON mail protocol and CalDAV task specification, both served by Stalwart |
| **Easy DKIM** | SES-managed DKIM keys, published as three CNAMEs |
| **RPO / RTO** | Recovery point objective (data loss window) / recovery time objective (downtime) |
