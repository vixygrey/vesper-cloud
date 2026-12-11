# Self-Hosted Cloud, AI & Privacy Gateway on AWS — Project Overview

> **Status:** Architecture Narrative (Rev 3). For normative implementation details, exact image versions/digests, paths, and acceptance criteria, see [`specs/design.md`](./specs/design.md) and [`specs/requirements.md`](./specs/requirements.md) (precedence defined in [`AGENTS.md`](./AGENTS.md) §5).
> **Project Identifier:** `vixygrey-server` (SSM prefix `/vixygrey-server/*`, non-identifying S3 `bucketPrefix` such as `vg-000000`).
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
| Gmail / Google Workspace mail | **Stalwart** (SMTP/IMAP/JMAP) + **Amazon SES** relay | Outbound via SES for deliverability |
| Google Calendar / Contacts | **Stalwart** CalDAV / CardDAV | |
| Google Drive & cold archives | **S3 + `rclone crypt`** direct from devices (no file server on EC2) | End-to-end encrypted (`-drive` + `us-east-2` replica; `-archive` in Deep Archive with Object Lock); see `ADR-0019` |
| Google Photos | **Ente** (museum + web) on S3 | End-to-end encrypted; ML runs on device |
| GitHub | **Forgejo** | CI (Actions) out of scope for v1 |
| Bitwarden (service) | **Your own Git-synced secret manager**, with **Forgejo** as its remote | Encrypted on the client; the server only stores ciphertext in a Git repo |
| Pushover | **ntfy** | Also the UnifiedPush distributor |
| Feedly | **FreshRSS** | Google Reader API for mobile clients |
| Pocket / bookmarking | **Linkding** | |
| Commercial VPN (partial) | **WireGuard** + **Blocky** | Trusted egress + DNS filtering, *not* anonymity |
| Hosted AI coding tools | **Amazon Bedrock** from the desktop harness | |
| Host cloud bootstrap / backups | **`vixygrey-agent`** (Rust) + **`rustic`** (Rust) + **`restic`** (verifier) | See `ADR-0018`; reverse proxy is Caddy (Ferron deferred after PoC) |
### 1.3 Non-goals (v1)

- High availability. This is a single host in a single AZ; recovery comes from backups.
- Collaborative document and spreadsheet editing (Google Docs/Sheets equivalent).
- CI runners (Forgejo Actions). They would need a separate host.
- Anonymity-grade VPN.
- Multi-user or family tenancy beyond basic account creation by the admin.
- Any regulated data (PHI, PCI). Nothing in this design is built for compliance scope.
- Third-party file sharing and browser-based file management (personal files use client-encrypted `rclone crypt` direct to S3 per `ADR-0019`).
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
| P1 | **Everything as code** | CDK defines AWS resources. A versioned config bundle defines host config. Nothing is configured by hand except the documented manual steps. |
| P2 | **Small, single-purpose services** | Mostly Go/Rust binaries, no Nextcloud-style monoliths, one container per concern. |
| P3 | **Declarative containers** | Rootful Podman managed by systemd Quadlets (`.container` and `.network` only; Ubuntu 24.04 ships Podman 4.9). |
| P4 | **Minimal long-lived credentials** | Use the instance profile and IMDSv2 wherever an SDK supports it. Where it can't (SES SMTP, possibly Ente), use narrowly scoped IAM users whose secrets live in SSM SecureString and are rendered at boot. |
| P5 | **VPN-gated admin plane** | SSH, admin UIs, DNS and sync are reachable only through WireGuard. This is enforced by host firewall, bind addresses, split-horizon DNS and Caddy matchers, in layers. |
| P6 | **Recoverable by construction** | Keys are generated once and stored off-box. Bootstrap is idempotent. The S3 buckets are versioned and the instance can't purge them. |
| P7 | **Controlled updates** | OS security patches apply automatically outside the backup window; container images pin exact versions + SHA256 digests updated via Renovate PRs (ADR-0017). |
| P8 | **Fits a 4 GB Graviton host** | Every service has a memory budget, and new services must justify their footprint. |

---

## 3. Architecture at a Glance

```
                               Internet
                                  │
            ┌─────────────────────┼──────────────────────────┐
            │ Public DNS (Route 53)                          │
            │  mail/git/photos/photos-api/albums/            │
            │  ntfy/rss/links/autoconfig  →  Elastic IP      │
            └─────────────────────┬──────────────────────────┘
                                  │
                     ┌────────────▼────────────┐   Security Group:
                     │   EC2 t4g.medium (ARM)  │   25,80,443,465,587,993,
                     │   Ubuntu 24.04 LTS      │   22/tcp (Forgejo), 51820/udp
                     │   nftables host FW      │
                     └────────────┬────────────┘
        ┌──────────────────────────┼──────────────────────────────────┐
        │ eth0 (private IP / EIP)  │                wg0 10.8.0.1/24   │
        │                          │                                  │
        │  ┌───────────────────────▼───────┐   ┌─────────────────────┐│
        │  │ Caddy :80/:443 (TLS, routing) │   │ sshd  10.8.0.1:22   ││
        │  │  public paths → anyone        │   │ Blocky 10.8.0.1:53  ││
        │  │  admin paths → 10.8.0.0/24    │   │  (split-horizon DNS)││
        │  └───────┬───────────────────────┘   └─────────────────────┘│
        │          │ selfhosted.network                               │
        │  ┌───────▼──────────────────────────────────────────────┐   │
        │  │ Stalwart  Forgejo  Ente(museum+web+pg)               │   │
        │  │ ntfy  FreshRSS  Linkding                             │   │
        │  └───┬─────────────┬──────────────┬─────────────────────┘   │
        │      │:25/465/587/993 direct      │ /srv on EBS (data vol)  │
        └──────┼─────────────┼──────────────┼─────────────────────────┘
               │             │              │
      SES relay:587   S3 Gateway Endpoint   rustic (daily)
               │             │              │
        ┌──────▼───┐  ┌──────▼──────────────▼────────────┐   ┌───────────────┐
        │ Amazon   │  │ S3 (EC2): ente-photos | mail-blobs│  │ CloudWatch    │
        │ SES      │  │           ec2-backups (versioned) │  │ alarms → SNS  │
        └──────────┘  └──────────────────────────────────┘   │ → alertEmail  │
                                                             └───────────────┘
   Clients (direct HTTPS to AWS S3 & Bedrock via IAM Identity Center)
   ├── Desktop (Linux/macOS) — WireGuard 10.8.0.3 (split tunnel); JMAP, CalDAV/CardDAV,
   │                           Git/SSH, secrets CLI; rclone crypt → S3 (-drive & -archive);
   │                           Bedrock via own SSO creds
   └── Phone (CalyxOS)       — WireGuard 10.8.0.2; Ente, ntfy (UnifiedPush), Termux
                               (secrets CLI + on-demand rclone crypt → -drive only)
```

**Trust zones**

| Zone | Who can reach it | How it's enforced |
|---|---|---|
| **Public** | Anyone | SG allowlist, then nftables, then Caddy public-path allowlist |
| **VPN** | WireGuard peers (`10.8.0.0/24`) | Not in the SG at all. nftables accepts on `wg0` only. Services bind `10.8.0.1`. Caddy `remote_ip` |
| **Internal** | Containers only | Podman bridge `selfhosted.network`; no host port published |
| **AWS control plane** | Admin's AWS identity | IAM; SSM Session Manager for break-glass |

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
| 80, 443 | TCP | 0.0.0.0/0 | HTTP→HTTPS redirect, ACME, HTTPS (Caddy) |
| 465, 587 | TCP | 0.0.0.0/0 | SMTP submission (Stalwart) |
| 993 | TCP | 0.0.0.0/0 | IMAPS (Stalwart) |
| 22 | TCP | 0.0.0.0/0 | Forgejo Git SSH, published on the private ENI address only [D7] |
| 51820 | UDP | 0.0.0.0/0 | WireGuard |

Host SSH (`10.8.0.1:22`) and DNS (53) are reachable only through the tunnel; nftables plus bind addresses enforce that. Public port 22 belongs to Forgejo, which doesn't conflict because host sshd binds only the WireGuard address.

### 4.3 Compute — `ComputeConstruct`

| Setting | Value |
|---|---|
| Instance | `t4g.medium` (2 vCPU, 4 GiB, Graviton) |
| AMI | Canonical Ubuntu 24.04 LTS ARM64 via `MachineImage.fromSsmParameter('/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id')` |
| Launch | `ec2.LaunchTemplate` with `requireImdsv2: true`, **`httpPutResponseHopLimit: 2`** |
| Root volume | 20 GB gp3, encrypted (OS + container images) |
| Data volume | 40 GB gp3, encrypted, mounted at `/srv`, `RemovalPolicy.RETAIN`/`SNAPSHOT` |
| Credit spec | **`unlimited`**, with a `CPUSurplusCreditsCharged` alarm [D5] |
| UserData | Minimal loader only (§17.2) |
| Detailed monitoring | Off (basic 5-min metrics are enough) |

### 4.4 Object storage — `StorageConstruct`

All buckets: `BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`, `enforceSSL: true`, **`versioned: true`**, `RemovalPolicy.RETAIN`.

| Bucket | Purpose | Lifecycle | CORS |
|---|---|---|---|
| `<bucket-prefix>-ente-photos` | Ente object store | Noncurrent versions expire after 30 days; abort incomplete multipart after 7 days | GET/PUT/POST/DELETE/HEAD from `https://photos.<domain>`, `https://albums.<domain>`; expose `ETag` |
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
| Config bundle | `s3:GetObject` | CDK asset object |
| Secrets | `ssm:GetParameter(s)`, `GetParametersByPath`, `kms:Decrypt` (aws/ssm) | `arn:aws:ssm:<region>:<acct>:parameter/vixygrey-server` and `parameter/vixygrey-server/*` |
| Stalwart ACME DNS-01 [D2] | `route53:ChangeResourceRecordSets` limited by `route53:ChangeResourceRecordSetsNormalizedRecordNames` = `_acme-challenge.*` and `ChangeResourceRecordSetsRecordTypes` = `TXT`; plus `route53:GetChange`, `ListResourceRecordSets` | the hosted zone |
| CloudWatch | `cloudwatch:PutMetricData` (namespace condition `VixygreyServer`) | `*` |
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
| `mail`, `git`, `photos`, `photos-api`, `albums`, `ntfy`, `rss`, `links`, `autoconfig` | A | EIP |
| `<domain>` | MX 10 | `mail.<domain>` |
| `<domain>` | TXT (SPF) | `v=spf1 include:amazonses.com -all` |
| `_dmarc` | TXT | `v=DMARC1; p=quarantine; rua=mailto:dmarc@<domain>; adkim=s; aspf=r` (start at `p=none` during warm-up) |
| SES Easy DKIM ×3 | CNAME | Auto-published by `ses.EmailIdentity` |
| `bounce` (MAIL FROM) | MX + TXT | Auto-published by `EmailIdentity({ mailFromDomain })`. Do not duplicate |
| `_caldavs._tcp`, `_carddavs._tcp` | SRV | `0 1 443 mail.<domain>` |
| `_imaps._tcp`, `_submissions._tcp` | SRV | `0 1 993 mail.<domain>` / `0 1 465 mail.<domain>` |
| `autoconfig` | A or CNAME | EIP / `mail.<domain>` (served by Stalwart) |
| `_mta-sts`, `mta-sts` | TXT / A | Optional, phase 2 |
| `_smtp._tls` | TXT | TLS-RPT, optional, phase 2 |

**SES:** the identity lives in `sesRegion` (same region as the SMTP endpoint Stalwart uses). Production access (leaving the sandbox) is a manual request.

### 4.7 Budgets & monitoring — `BudgetsConstruct`, `MonitoringConstruct`

| Item | Threshold / Action |
|---|---|
| Monthly cost budget | Alerts at 80% actual and 100% forecast → `alertEmail` |
| Data-transfer-out usage budget | Alerts at 70 GB and 90 GB of the 100 GB/month free allowance |
| `StatusCheckFailed_System` | **EC2 recover** action + SNS |
| `StatusCheckFailed_Instance` | SNS (optionally reboot action) |
| `CPUSurplusCreditsCharged` | SNS [D5] |
| Backup heartbeat | Custom metric `SelfHost/BackupSuccess`; alarm on **missing data** for more than 26 h |

---

## 5. Network & Access Model

### 5.1 WireGuard

| Peer | Address | Tunnel mode | DNS |
|---|---|---|---|
| Server | `10.8.0.1/24` | — | — |
| Phone (CalyxOS) | `10.8.0.2/32` | Full tunnel, with per-app exclusions for video streaming | `10.8.0.1` |
| Desktop | `10.8.0.3/32` | **Split** (`AllowedIPs = 10.8.0.0/24`) by default, plus a second full-tunnel profile for untrusted Wi-Fi [D1] | `10.8.0.1` |
| Spare / recovery | `10.8.0.4/32` | Pre-provisioned, stored offline | `10.8.0.1` |

- `net.ipv4.ip_forward=1`; nftables masquerades `10.8.0.0/24` out of `eth0`.
- Server and peer keys are generated **once**, stored in SSM, and read by bootstrap, never regenerated.
- AWS source/destination checking can stay **on**, because masquerading makes the egress traffic look like it comes from the instance.

### 5.2 Host firewall (nftables, `inet selfhost` table)

```
input  (policy drop)
  ct state established,related accept
  iif lo accept
  iif wg0 accept                         # VPN peers: ssh, dns, admin
  iif eth0 udp dport 51820 accept
  iif eth0 tcp dport {22,25,80,443,465,587,993} accept   # 22 = Forgejo (DNAT); host sshd is on 10.8.0.1 only
  icmp/icmpv6 essentials accept
forward (policy drop)
  ct state established,related accept
  iif wg0 oif eth0 accept                # VPN egress
  (Podman/netavark rules live in their own tables — verify coexistence)
postrouting (nat)
  ip saddr 10.8.0.0/24 oif eth0 masquerade
```

Second layer: `sshd ListenAddress 10.8.0.1` and Blocky published on `10.8.0.1` only.
### 5.3 Split-horizon DNS

| Resolver | `git.<domain>` resolves to | Effect |
|---|---|---|
| Public (any internet client) | EIP | Public paths only |
| Blocky on `10.8.0.1` (VPN clients) | **`10.8.0.1`** | Traffic arrives on `wg0` with a `10.8.0.x` source, so Caddy admits admin paths |

Blocky `customDNS` maps every service hostname to `10.8.0.1`. Upstream is DoH (Quad9 primary, Cloudflare secondary). Blocklists: StevenBlack + OISD. When the VPN is down, clients fall back to public DNS and get the public view, so nothing breaks except admin access.

### 5.4 Caddy routing policy

For each host, **allowlist public paths** and restrict everything else:

```
git.<domain> {
    @admin path /admin* /-/admin*        # match the site-admin path of the pinned Forgejo version
    handle @admin {
        @vpn remote_ip 10.8.0.0/24
        handle @vpn { reverse_proxy forgejo:3000 }
        respond 404
    }
    reverse_proxy forgejo:3000
}

mail.<domain> {
    @public path /.well-known/* /jmap* /dav/* /auth/*   # verify the exact list for the pinned Stalwart version
    handle @public { reverse_proxy stalwart:8080 }
    @vpn remote_ip 10.8.0.0/24
    handle @vpn { reverse_proxy stalwart:8080 }
    respond 404
}
```

The same pattern applies to `links.` (Django admin) and `rss.`.
Caddy also serves `/.well-known/caldav` and `/.well-known/carddav` redirects for CalDAV/CardDAV client discovery.

---

## 6. Service Catalog

All web services attach to `selfhosted.network` (rootful Podman bridge). Images are **fully qualified** and pinned to **exact versions + SHA256 digests** updated via Renovate PRs (ADR-0017; no `AutoUpdate=registry`). Common Quadlet hardening: `NoNewPrivileges=true`, `DropCapability=ALL` (add back only what's required), `ReadOnly=true` where the app allows, a memory cap via `PodmanArgs=--memory=…`, no `:Z`. See [`specs/design.md` §4](./specs/design.md) for the normative version matrix.

| Service | Image (pinned with `@sha256:...` via Renovate) | Hostname / bind | Internal port | Persistent data | DB | Consistent backup method | Admin exposure | Mem budget* |
|---|---|---|---|---|---|---|---|---|
| Reverse proxy (Caddy active; Ferron deferred) | `docker.io/library/caddy:<2.x-alpine>` *(Ferron 2.8.1 failed Criterion 8, ADR-0018)* | `:80/tcp`, `:443/tcp` (0.0.0.0) | — | `/srv/caddy/{data,config}` | — | file copy | n/a | 64 MB |
| Stalwart | `docker.io/stalwartlabs/stalwart:<1.x>` | `mail.`; host `:25,:465,:587,:993` | 8080 | `/srv/stalwart` + S3 `${bucketPrefix}-mail-blobs` [D9] | RocksDB (embedded) | Built-in online RocksDB checkpoint backup; blobs protected by S3 versioning | VPN (Caddy policy) | 384 MB |
| Forgejo | `codeberg.org/forgejo/forgejo:<15.x-rootless>` (LTS) | `git.`; host `<private-ip>:22 -> 2222` [D7] | 3000, 2222 | `/srv/forgejo` (incl. the secrets repo) | SQLite | `sqlite3 .backup` (**critical**: holds the secrets repo) | VPN | 384 MB |
| Ente server | `ghcr.io/ente/server:<pinned>` | `photos-api.` | 8080 | S3 + rendered `museum.yaml` | → Postgres | — | CLI only | 192 MB |
| Ente web | `ghcr.io/ente/web:<pinned>` | `photos.`, `albums.` | 3000/3002 | — (static) | — | — | — | 96 MB |
| Postgres | `docker.io/library/postgres:<16.x-alpine>` | internal only | 5432 | `/srv/ente/postgres` | Postgres | `pg_dumpall` | — | 256 MB |
| ntfy | `docker.io/binwiederhier/ntfy:<v2.x>` | `ntfy.`; loopback `127.0.0.1:2586` | 80 | `/srv/ntfy` | SQLite (auth + cache) | `sqlite3 .backup` | n/a | 48 MB |
| FreshRSS | `docker.io/freshrss/freshrss:<1.x>` | `rss.` | 80 | `/srv/freshrss` | SQLite | `sqlite3 .backup` | in-app | 128 MB |
| Linkding | `docker.io/sissbruecker/linkding:<1.x>` | `links.` | 9090 | `/srv/linkding` | SQLite | `sqlite3 .backup` | VPN (Django admin) | 192 MB |
| Blocky | `ghcr.io/0xerr0r/blocky:<v0.x>` | `10.8.0.1:53` tcp/udp | — | config in `/etc/vixygrey-server/config/blocky` | — | rebuildable from Git | VPN only | 160 MB |

\*These are starting caps to tune after a week of `podman stats`. Total ≈ **2.0 GB** across 10 containers (after removing SFTPGo and Syncthing per `ADR-0019`), leaving generous room for the OS, page cache and burst. Add a 2 GB swapfile or zram.

### 6.1 Service notes

- **Stalwart:** TLS for 465/587/993 comes from Stalwart's own ACME client using DNS-01 on Route 53 (a built-in provider) [D2]. Message bodies and attachments go to the S3 blob store `<bucket-prefix>-mail-blobs`; only the index stays on `/srv` [D9]. Trust Caddy as a proxy (forwarded headers) for HTTP. Outbound relay is `email-smtp.<sesRegion>.amazonaws.com:587` with STARTTLS. Let SES Easy DKIM sign outbound mail; don't double-sign.
- **Forgejo:** `DISABLE_REGISTRATION=true`, `REQUIRE_SIGNIN_VIEW=true`, `SSH_PORT=22` (container port published on the instance's private IP:22) [D7], SMTP through Stalwart. It is also the sync remote for your secret manager, so it now holds the most valuable data on the box (see §6.2).
- **Ente:** the mobile and desktop apps are pointed at `https://photos-api.<domain>`. `museum.yaml` sets `apps.public-albums: https://albums.<domain>`, S3 bucket config, `key.*`/`jwt.*` secrets from SSM, and SMTP through Stalwart for OTPs. Admin whitelisting is done with the Ente CLI.
- **ntfy:** declarative `auth-default-access: deny-all`, `auth-users`, `auth-access` (`*:up*:write-only` for UnifiedPush and `server:alerts:wo`), and `auth-tokens` rendered from SSM. Also published on `127.0.0.1:2586` for reliable host alerting.
- **Blocky unit:** `Requires=wg-quick@wg0.service` and `After=wg-quick@wg0.service`.
### 6.2 Secrets repository (your Git-synced secret manager)

Vaultwarden is out of scope. Passwords and secrets come from your own secret manager, which encrypts on the client and syncs through a private Forgejo repo. That changes a few things:

| Concern | Design |
|---|---|
| What the server holds | Ciphertext only, in a private repo. Forgejo never sees keys or plaintext |
| Transport | Git over SSH (`git@git.<domain>:<user>/<secrets-repo>.git`, port 22, key-only auth). **Public by decision (D14)**, so devices sync with or without the tunnel; the server only ever sees ciphertext |
| Access control | A dedicated Forgejo user or deploy key per device, write access to that one repo only, so a lost device can be revoked alone |
| Integrity | Protect the default branch against force-push and deletion so a compromised device can't rewrite history; optionally require signed commits |
| History | Git keeps every past ciphertext forever. Rotating the master key doesn't protect old revisions unless history is rewritten, so treat key rotation as "re-encrypt + rewrite + re-clone everywhere" |
| Durability | Every device clone is a full replica; Forgejo is restored from restic; the repo can also be mirrored to a second remote |
| Server-side secrets | Unchanged: the server reads its own secrets from SSM (§8). Your secret manager is for humans and devices |
| Phone | Termux running your secret manager's CLI, with its own SSH key (D13). A native Android client can replace it later without server changes |

### 6.3 Quadlet dependency order

```
wg-quick@wg0 ──► blocky
selfhosted.network ──► postgres ──► ente-museum ──► ente-web
                   ├─► stalwart ──► (forgejo, ente-museum use it for SMTP; soft dependency)
                   ├─► forgejo, ntfy, freshrss, linkding
                   └─► caddy  (Wants= all upstreams; starts last)
```

---

## 7. Mail Architecture

```
Inbound:   Internet MTA ──25──► Stalwart ──► mailbox (RocksDB)
Clients:   IMAPS 993 / Submission 465,587 / JMAP + CalDAV + CardDAV via Caddy 443
Outbound:  Client ─► Stalwart (submission, auth) ─► SES SMTP :587 ─► Internet
App mail:  Forgejo, Ente ─► stalwart:587 (internal, per-app creds) ─► SES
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
| WireGuard server private key | Once, by `scripts/gen-wireguard.sh` | SSM `/selfhost/wireguard/server_key` | bootstrap → `/etc/wireguard/wg0.conf` |
| WireGuard peer keys | Once | Peer devices + password manager | clients |
| restic repository password | Once | SSM `/selfhost/restic/password` **and offline copy** | backup script |
| SES SMTP user/password | IAM user + derivation (manual/custom resource) | SSM | Stalwart |
| Ente `key.encryption`, `key.hash`, `jwt.secret` | `gen-random-keys` | SSM | museum.yaml |
| Postgres password | Random | SSM | museum, postgres |
| Per-app SMTP creds | Once | SSM + Stalwart | apps |
| ntfy `server` token | Once | SSM | backup script, alerts |
| Forgejo `SECRET_KEY`, `INTERNAL_TOKEN` | Once | SSM | forgejo |
| SSH host keys | Once | SSM (or accept a host key change on restore) | sshd |

### 8.2 Rules

1. No secret appears in the CDK source, the config bundle, or the Git history. Templates reference placeholders that bootstrap renders from SSM.
2. Rendered files are `0600 root:root` under `/etc/selfhost/secrets/` and injected through Quadlet `EnvironmentFile=` or a bind mount.
3. Rotation: SES SMTP and any IAM-user keys yearly; restic password never (re-keying is possible with `restic key add/remove`).
4. **Bootstrapping the bootstrap:** the restic password and the SSM parameter names have to be recoverable without the server. Keep them in your secret manager *and* in an offline escrow. Because every device holds a full clone of the secrets repo, you can read the restic password even when the server is gone.

### 8.3 Human identities

| Human | Identity | Scope |
|---|---|---|
| Admin (AWS) | IAM Identity Center user, MFA | CDK deploy, SSM break-glass |
| Admin (desktop AI) | Identity Center permission set `BedrockInvoke` (+ optional S3 read) | Bedrock only |
| App accounts | Per-app local accounts. SSO/OIDC is out of scope for v1 | — |

---

## 9. Data Placement & Storage

| Data | Primary location | Copies | Durability notes |
|---|---|---|---|
| Photos/videos | S3 `ente-photos` (E2EE ciphertext) | S3 versioning + **replica in us-east-2** [D12] | Ciphertext is useless without user keys |
| Mail bodies | S3 `mail-blobs` | S3 versioning (30 days of noncurrent) | [D9] |
| Mail index | EBS `/srv/stalwart` | restic daily (Stalwart export) | Rebuildable only from the export, so it's backed up |
| Git repos | EBS `/srv/forgejo` | restic daily, plus clones on clients | |
| Secrets repo (ciphertext) | EBS `/srv/forgejo` | Every device clone, restic daily, optional second Git remote | Highest priority |
| Small app DBs | EBS `/srv/*` | restic daily | |
| Documents & media (`drive-crypt`) | S3 `<bucket-prefix>-drive` (`INTELLIGENT_TIERING`) + desktop local docs | `us-east-2` `<bucket-prefix>-drive-replica` (delete-marker replication off) | Zero-knowledge `rclone crypt`; desktop `bisync` for `docs/`; on-demand mount/copy for `media/`; offline key escrow required |
| Cold archives (`archive-crypt`) | S3 `<bucket-prefix>-archive` (`DEEP_ARCHIVE`) | Multi-AZ S3 durability (no CRR by default) | S3 Object Lock governance (1 year); hours to restore; offline key escrow required |
| Host config | Git (this repo) + config bundle in S3 | — | Rebuildable |
| Secrets | SSM Parameter Store | Offline escrow for `rustic`/`restic` password + `drive-crypt` / `archive-crypt` keys | Crypt keys never stored in SSM or on EC2 |
**Growth watchlist:** `/srv` usage (alarm at 75%), Stalwart store size, Forgejo LFS, and container image cache on the root volume (`podman image prune` weekly).

---

## 10. Backup & Disaster Recovery

### 10.1 Objectives

| Metric | Target |
|---|---|
| RPO (EBS-resident data) | 24 h (daily `rustic` backup) |
| RPO (S3-resident data) | ≈ 0 for loss; 30 days for undoing deletions or overwrites |
| RTO (full host loss) | ≤ 2 h hands-on |

### 10.2 Layers

1. **`rustic` → S3** (daily, 03:15 UTC, with weekly independent `restic check`): application-consistent dumps plus `/srv` (excluding live DB files), `/etc/wireguard`, `/etc/containers/systemd`, `/etc/vixygrey-server` (non-secret).
2. **S3 versioning** on all buckets, with the instance denied version purge.
3. **EBS snapshots** via Data Lifecycle Manager (daily, keep 7) for fast whole-volume rollback.
4. **Clients as replicas:** Git clones (including the secrets repo) and desktop local documents (`rclone bisync`).

### 10.3 Backup job — `/usr/local/sbin/backup-to-s3.sh`

```
1. Pre-dump (to /srv/_dumps, then fsync):
   - sqlite3 .backup for forgejo, ntfy (auth+cache), freshrss, linkding
   - podman exec postgres pg_dumpall | zstd
   - Stalwart 1.x built-in online RocksDB checkpoint backup (zero downtime)
2. rustic -P vixygrey-server backup   (uses /etc/rustic/vixygrey-server.toml; excludes live DBs & secrets)
3. rustic -P vixygrey-server forget --prune   (keep 7 daily / 4 weekly / 6 monthly)
4. restic check --read-data-subset=5%   (weekly independent second-implementation check)
5. On success: vixygrey-agent metric put BackupSuccess 1; vixygrey-agent notify (priority low)
   On failure: vixygrey-agent notify (priority high); missing heartbeat triggers CloudWatch alarm
```

Repository: `${bucketPrefix}-ec2-backups` (S3 Standard, IMDSv2 instance profile). The runner unit is tool-neutral `backup.service` and the schedule is `backup.timer` (`OnCalendar=*-*-* 03:15:00 UTC`, `Persistent=true`, `systemd-inhibit --what=shutdown`).

### 10.4 Bare-metal restore (outline; full procedure goes in `docs/runbooks/restore.md`)

1. `cdk deploy` (or replace the instance). The EIP, buckets, data volume (if retained) and SSM parameters survive.
2. Constant UserData verifies and installs `vixygrey-agent`, fetches the host bundle, and runs `bootstrap.sh`, bringing up WireGuard **with the original keys**, so clients reconnect with no changes.
3. Stop all Quadlet units.
4. Restore `/srv` and `/etc/*` paths using `rustic restore` or `restic restore` (both tools share the repository format and are documented in `docs/runbooks/restore.md`).
5. Load dumps: copy SQLite backups into place; `psql < dumpall`; restore Stalwart checkpoint.
6. Start units in dependency order; run verification (§17.4).
7. Confirm mail flow, push, sync, and a photo upload end to end.

**Test cadence:** mandatory go-live restore drill before production cutover, then quarterly into a throwaway instance alternating between `rustic` and `restic`.
---

## 11. Updates & Patching

| Layer | Mechanism | Policy |
|---|---|---|
| Host packages | `unattended-upgrades` | Security pocket; **auto-reboot 05:30 UTC** when required (backups hold a `systemd-inhibit` lock) |
| Containers | Renovate PRs (ADR-0017) | Exact version + SHA256 digest pinning; `podman-auto-update.timer` disabled; deployed via PR + CI; `crun` default until gated `youki` soak passes (ADR-0018) |
| Non-apt host binaries | `host/manifest/binaries.toml` + Renovate PRs (`NFR-SEC-005`) | Pinned exact version + SHA-256 (`rustic`, `youki`, `vixygrey-agent`); fail closed on mismatch |
| Rust host agent (`agent/`) | Cargo CI (`fmt`, `clippy`, `test`, `deny`, `audit`) + Renovate | Static `aarch64-unknown-linux-musl` GitHub release; delivered via IMDSv2 instance tags |
| Major versions | Manual PR in this repo | Snapshot → bump tag/digest → deploy bundle → verify |
| Forgejo | LTS track (`15.x-rootless` → v19 LTS in 2027) | Follow LTS only |
| Ubuntu | 24.04 LTS | Plan the 26.04 move after its first point release |
| CDK / Node / Actions deps | Renovate PRs | Weekly/monthly |
---

## 12. Monitoring & Alerting

| Signal | Source | Destination |
|---|---|---|
| Host/system impairment | CloudWatch status checks | SNS → email; auto-recover |
| Backup success | Custom metric + ntfy | CloudWatch alarm on missing data; ntfy `alerts` |
| Container failure | systemd `OnFailure=notify-ntfy@%n.service` | ntfy `alerts` |
| Disk usage > 75% | Small timer script | ntfy + metric |
| Cert expiry < 14 days | Timer script (Caddy + Stalwart) | ntfy |
| Cost / egress | AWS Budgets | email |
| Mail bounce/complaint rate | SES configuration set → SNS | email |

Rule of thumb: anything that can take the host down alerts **through AWS**; routine app signals go through ntfy.

---

## 13. Client Ecosystem

### 13.1 Desktop (Linux/macOS)

Client choice is personal and isn't prescribed here [D11]. Any client that speaks these protocols works.

| Function | Protocol | Endpoint |
|---|---|---|
| VPN | WireGuard (split tunnel + full-tunnel profile) | peer `10.8.0.3` |
| Mail | JMAP (or IMAP 993 + submission 465/587) | `https://mail.<domain>/.well-known/jmap` |
| Calendar / contacts | CalDAV / CardDAV | `https://mail.<domain>` (SRV and `/.well-known` discovery) |
| Drive (documents & media) | `rclone crypt` direct to S3 (`DriveSync` SSO profile) | `s3://<bucket-prefix>-drive` (`docs/` via scheduled `bisync`; `media/` via `mount` / `copy`) |
| Cold archives | `rclone crypt` direct to S3 (`ArchiveWrite` SSO profile) | `s3://<bucket-prefix>-archive` (`DEEP_ARCHIVE`, Object Lock) |
| Git | Git over SSH | `git@git.<domain>:<user>/<repo>.git` |
| Passwords / secrets | Your secret manager over Git/SSH | `git@git.<domain>:<user>/<secrets-repo>.git` |
| RSS | Google Reader API | `https://rss.<domain>` |
| Notifications | ntfy HTTP/WebSocket | `https://ntfy.<domain>` |
| AI coding/specs | Bedrock with IAM Identity Center credentials (§14) | Bedrock in `bedrockRegions` |

### 13.2 Mobile (CalyxOS)

Apps are named only where the server depends on them [D11].

| Function | App / protocol | Notes |
|---|---|---|
| VPN + DNS | **WireGuard** app | DNS `10.8.0.1`; per-app exclusions for video streaming and sites that block AWS addresses |
| Push | **ntfy** app as UnifiedPush distributor | Needs the `up*` write ACL |
| Photos | **Ente Photos** app | Custom server `https://photos-api.<domain>` |
| Passwords / secrets | **Termux** + your secret manager's CLI [D13] | Own SSH key; Git over SSH to Forgejo |
| Drive (on demand) | **Termux** + `rclone` (`drive-crypt`) | IAM Identity Center device-code login (`DriveSync`), or documented `phone-drive` fallback IAM user; no background sync; no archive access |
| Mail | IMAP / SMTP submission | IMAP IDLE for push |
| Calendar / contacts | CalDAV / CardDAV | Periodic sync unless WebDAV-Push is verified |
| RSS | Google Reader API | |
| Bookmarks | Linkding web UI | |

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
| Containers (sum of caps across 10 services, §6) | ~2.0 GB |
| Page cache / headroom | ~1.6 GB |
| Swap/zram safety net | 2 GB |

If sustained usage goes above 80%, move to `t4g.large` (8 GiB). The upgrade is a one-line CDK change plus a stop/start.

### 15.2 Indicative monthly cost (us-west-2 on-demand list prices, which match us-east-1 for these items as far as I know; verify in the AWS Pricing Calculator)

| Item | Approx. USD/mo |
|---|---|
| t4g.medium on-demand (730 h) | ~24.50 |
| Public IPv4 (EIP, attached) | ~3.65 |
| EBS gp3 60 GB (root 20 + data 40) | ~4.80 |
| EBS snapshots (incremental, DLM) | ~1–3 |
| S3 Standard (photos + mail blobs + backups, e.g. 170 GB) | ~3.90 |
| S3 Intelligent-Tiering (`-drive` + `us-east-2` `-drive-replica` + replication transfer) | ~2× drive storage + ~$0.02/GB replicated |
| S3 Glacier Deep Archive (`-archive`, 180-day min, retrieval fees when thawed) | ~$1/TB/mo |
| Photo replica in us-east-2 (e.g. 150 GB) + replication transfer | ~3.50 + ~$0.02/GB replicated |
| CPU surplus credits (unlimited mode, D5) | 0 normally; alarmed |
| S3 requests | <1 |
| SES (low volume) | <1 |
| Route 53 hosted zone | 0.50 |
| Data transfer out (incl. direct S3 video streaming) | 0 within the 100 GB/mo free allowance (watched by egress budget) |
| CloudWatch alarms (a handful) | ~0.50 |
| **Baseline** | **≈ $45–52** + Bedrock usage |
Levers: a 1-year Compute Savings Plan (roughly a third off compute), keeping photos on S3 Intelligent-Tiering, and watching egress if family members are added.

---

## 16. Repository Layout & Deliverables

```
.
├── README.md
├── OVERVIEW.md                  ← this document
├── cdk/
│   ├── bin/app.ts
│   ├── lib/
│   │   ├── selfhost-stack.ts
│   │   ├── replica-stack.ts     (photo & drive replica buckets in us-east-2)
│   │   ├── constructs/
│   │   │   ├── networking.ts    (VPC, SG, EIP, S3 gateway endpoint)
│   │   │   ├── storage.ts       (5 primary buckets, versioning, Intelligent-Tiering, Object Lock, CRR, CORS)
│   │   │   ├── compute.ts       (launch template, role, data volume, constant zero-AWS-CLI UserData)
│   │   │   ├── dns-mail.ts      (9 A records, mail DNS, SES identity, MAIL FROM)
│   │   │   ├── secrets.ts       (SSM parameter paths, IAM users for SES/fallbacks)
│   │   │   ├── sso-device-access.ts (IAM Identity Center BedrockInvoke, DriveSync, ArchiveWrite)
│   │   │   ├── config-bundle.ts (deterministic zip s3_assets.Asset + bundle SHA-256)
│   │   │   ├── monitoring.ts    (alarms, SNS, DLM)
│   │   │   └── budgets.ts
│   ├── cdk.json
│   ├── package.json
│   └── tsconfig.json
├── agent/                       ← Rust host agent workspace (vixygrey-agent, aarch64-musl)
│   ├── Cargo.toml
│   └── src/                     (bundle fetch, strict secrets render, host facts, metric put, notify)
├── host/                        ← packaged as the config bundle
│   ├── bootstrap.sh             (idempotent OS orchestration calling vixygrey-agent)
│   ├── manifest/binaries.toml   (pinned ARM64 non-apt binaries + SHA-256: rustic, youki)
│   ├── nftables/selfhost.nft.tmpl
│   ├── sysctl/99-vixygrey-server.conf
│   ├── ssh/sshd_config.d/10-vixygrey-server.conf
│   ├── wireguard/wg0.conf.tmpl
│   ├── quadlets/                (*.container, *.network)
│   ├── config/
│   │   ├── caddy/Caddyfile.tmpl *(or ferron/ferron.kdl.tmpl if PoC passes)*
│   │   ├── blocky/config.yml.tmpl
│   │   ├── rustic/vixygrey-server.toml.tmpl
│   │   ├── ente/museum.yaml.tmpl
│   │   ├── ntfy/server.yml.tmpl
│   │   ├── stalwart/{config.json,plan.ndjson.tmpl}
│   │   └── …
│   ├── systemd/                 (backup.{service,timer}, notify-ntfy@.service, disk-check/cert-check/podman-prune)
│   └── sbin/                    (backup-to-s3.sh, install-manifest-binaries.sh, disk-check.sh, cert-check.sh)
├── clients/
│   ├── desktop/                 (endpoint reference, WireGuard profiles, Bedrock/Drive/Archive SSO policies, rclone crypt + bisync templates)
│   └── mobile/                  (setup checklist: WireGuard, ntfy, Ente, Termux + secrets CLI + on-demand rclone drive)
├── scripts/
│   ├── gen-wireguard.sh
│   ├── seed-secrets.sh          (writes SSM SecureStrings)
│   └── verify.sh                (DNS, TLS, port scan, mail auth checks)
├── specs/
│   └── adr/                     (architecture decision records)
└── docs/
    └── runbooks/
        ├── deploy.md
        ├── ses-production.md
        ├── restore.md
        ├── upgrade-major.md
        └── rotate-secrets.md
```

### Deliverables (revised from brief §6)

1. CDK project: the constructs above, typed props, and a `cdk.json` with context for `HostedZone.fromLookup`.
2. Quadlet units with ordering, fully-qualified stream-pinned images, capability drops, memory caps, and `AutoUpdate=registry` (no SELinux labels).
3. App config templates: Caddyfile, Blocky, `museum.yaml`, ntfy `server.yml`, Stalwart (SES relay, TLS source, internal submission), and harness Bedrock profile examples.
4. Runbooks: deploy sequence, SES production access, nmap audit, DNS/DKIM/DMARC verification, restore, major-upgrade, secret rotation.
5. `verify.sh` covering the success criteria in §1.4.

---

## 17. Deployment Sequence

### 17.1 Prerequisites

- An AWS account with an Identity Center admin, plus `cdk bootstrap` for the target account/region.
- An existing Route 53 public hosted zone for `<domain>`.
- Node.js LTS, AWS CDK v2, AWS CLI v2, `wg`, `restic` (for local restore tests).

### 17.2 First deploy

```
1. scripts/gen-wireguard.sh            # server + peer keys into .secrets/
2. scripts/seed-secrets.sh             # writes /vixygrey-server/* SecureStrings
3. cd cdk && npx cdk deploy --all      # VPC, SG, EIP, buckets, role, A records, alarms, instance
   UserData (constant loader, < 2 KB):
     install official AWS CLI v2 ARM64 installer (PGP-verified) + jq + unzip
     read /vixygrey-server/bundle/s3-uri from SSM, download & extract host bundle
     /opt/vixygrey-server/host/bootstrap.sh
4. bootstrap.sh:
     packages (podman, wireguard, nftables, restic, sqlite3, chrony, unattended-upgrades)
     sync Chrony to 169.254.169.123; cap journald (14d / 256M)
     format/mount /srv by deterministic volume ID if empty; create 2 GiB swapfile
     sysctl, sshd (disable ssh.socket, ListenAddress 10.8.0.1), isolated nftables table
     render templates & secrets from SSM → /etc/vixygrey-server/
     wg-quick@wg0 enable --now (or wg syncconf)
     render & install Quadlets (incl. Forgejo private-IP drop-in) → quadlet -dryrun → start units
     enable timers (backup, disk-check, cert-check, podman-prune); disable podman-auto-update
5. Manual: one-time restic init, verify AWS AI Cost Budget, SES production access request,
           Anthropic model access in Bedrock, EIP rDNS request (optional)
6. App first-run: verify locked signups; create the private secrets repo, add per-device write deploy keys, protect default branch for all pushers
7. scripts/verify.sh + mandatory go-live restore drill (T5.6)
```

### 17.3 Config-only change

Edit under `host/`, run `cdk deploy` (the asset hash changes), then trigger `bootstrap.sh` via SSM Run Command or over SSH on the VPN. No instance replacement.

### 17.4 Verification checklist

- [ ] `nmap -Pn -p- <EIP>` shows only 22, 25, 80, 443, 465, 587, 993 (TCP) and 51820 (UDP, using `-sU`)
- [ ] Off-VPN: `/admin` on each host returns 404. On-VPN: it loads
- [ ] `dig @10.8.0.1 git.<domain>` → `10.8.0.1`; `dig @1.1.1.1 git.<domain>` → EIP
- [ ] SPF, DKIM and DMARC all pass on a message to an external mailbox (check headers)
- [ ] Inbound mail from an external provider arrives; IMAP/JMAP/CalDAV/CardDAV work
- [ ] Desktop `rclone bisync --resync` syncs `drive-crypt:docs` cleanly (and replicates to `us-east-2`), and a `DEEP_ARCHIVE` upload + `rclone backend restore` round-trip succeeds on `archive-crypt:`
- [ ] An Ente upload from phone and web succeeds; a public album opens on `albums.`
- [ ] UnifiedPush registration via ntfy works for at least one app
- [ ] A backup run succeeds; the heartbeat metric is present; `restic snapshots` lists it
- [ ] The quarterly restore drill completes inside the RTO

---

## 18. Decisions

All core D-list decisions settled 2026-12-10 (`ADR-0001` to `ADR-0014`). Post-D-list architecture records cover the Git-synced secret manager (`ADR-0015`), split-horizon DNS (`ADR-0016`), Renovate SHA256 digest pinning (`ADR-0017`), and Rust tooling adoption & gates (`ADR-0018`) in [`specs/adr/`](./specs/adr/README.md).

| # | Decision | Outcome | Notes |
|---|---|---|---|
| D1 | Desktop tunnel mode | **Split tunnel** + a full-tunnel profile for untrusted Wi-Fi | Admin access works either way through split DNS. EC2 egress is a data-center IP that strict sites still challenge; see the home exit node in §18.1 |
| D2 | Stalwart TLS source | **Stalwart ACME, DNS-01 on Route 53** | IAM limited to `_acme-challenge` TXT records; dedicated IAM user only if the provider can't use the instance role |
| D3 | Ente S3 auth | **Try the instance role; fall back to a scoped IAM user** | Tested in Phase 4 |
| D4 | Bedrock access | **Desktop IAM Identity Center (SSO)** | No Bedrock permission on the server |
| D5 | CPU credit mode | **Unlimited + `CPUSurplusCreditsCharged` alarm** | Never throttles; surplus charges are alarmed |
| D6 | IPv6 | **Off for v1** | IPv6 security-group rules removed |
| D7 | Forgejo SSH port | **22** | Published on the private ENI address; host sshd is VPN-only on `10.8.0.1:22` |
| D8 | Separate data volume | **Yes**: 20 GB root + 40 GB `/srv` | Data volume retained on instance replacement |
| D9 | Mail store | **S3 blob store from day one** | New bucket `<domain>-mail-blobs`; index stays on `/srv` |
| D10 | Region | **us-west-2 (Oregon)** | SES in us-west-2 too; confirm Bedrock model IDs with `list-inference-profiles` before building |
| D11 | Client apps in docs | **Don't name desktop apps**; name mobile apps only where the server depends on them | Docs describe protocols and endpoints |
| D12 | Photo replication | **Cross-region replication from day one** to us-east-2 | Separate stack; S3 service role; delete markers not replicated |
| D13 | Secrets on the phone | **Termux + your CLI** | A native client can replace it later without server changes |
| D14 | Secrets sync reachability | **Public SSH, key-only** | Per-device keys, branch protection, ciphertext only |

### 18.1 Future add-ons

| Add-on | What it gives | Shape |
|---|---|---|
| **Home exit node** (from D1) | A residential egress IP when away from home, so strict sites stop challenging VPN traffic | An always-on box at home (Pi or router) joins WireGuard as a peer. EC2 stays the hub for services; internet-bound traffic from roaming devices is routed out through the home peer. Limited by home upload speed; gives no anonymity |
| MTA-STS / TLS-RPT | Enforced TLS for inbound mail | DNS records + policy file served by Stalwart |
| Forgejo Actions runner | CI | On a separate host, not the 4 GB server |
| IPv6 dual-stack | IPv6 reachability | Revisit D6 |

---

## 19. Risks & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Single host failure | Medium | High | Auto-recover alarm, restic, data volume retention, quarterly restore drill |
| Compromised host destroys data | Low | Very high | Versioned buckets, deny version purge, offline restic password, EBS snapshots |
| Bad auto-update breaks a service | Medium | Medium | Stream pinning, auto-update rollback, `OnFailure` alerts |
| Mail deliverability issues | Medium | Medium | SES + DKIM/SPF/DMARC alignment, warm-up at `p=none`, bounce monitoring |
| Memory exhaustion (OOM) | Medium | Medium | Per-container caps, swap, alarm; `t4g.large` upgrade path |
| Egress overrun (VPN streaming, photo sharing) | Medium | Low–Medium | Per-app VPN exclusions, usage budget alerts |
| Lockout (VPN broken, SSH VPN-only) | Low | High | SSM Session Manager break-glass; spare WireGuard peer stored offline |
| Secrets repo history rewritten or wiped by a compromised device | Low | High | Per-device keys, branch protection against force-push, device clones as replicas, restic |
| Upstream project stalls (CalyxOS, Herald, small apps) | Medium | Low | Swappable clients; standard protocols (IMAP/JMAP/DAV/WebDAV) |
| Secret sprawl | Medium | Medium | SSM as the single source, rendered files `0600`, rotation runbook |
| AWS IP reputation on VPN egress | High | Low | Expected; per-app exclusions; not used for anonymity |

---

## 20. Glossary

| Term | Meaning |
|---|---|
| **Quadlet** | systemd generator that turns `.container`/`.network` files into Podman services |
| **IMDSv2** | Token-based EC2 instance metadata service; source of instance-profile credentials |
| **Split-horizon DNS** | Giving different answers to the same name depending on who asks (VPN vs internet) |
| **museum** | Ente's API server |
| **UnifiedPush** | Open push-notification standard; ntfy acts as the distributor on the phone |
| **JMAP** | Modern JSON mail/calendar/contacts protocol, served by Stalwart |
| **Easy DKIM** | SES-managed DKIM keys, published as three CNAMEs |
| **RPO / RTO** | Recovery point objective (data loss window) / recovery time objective (downtime) |
