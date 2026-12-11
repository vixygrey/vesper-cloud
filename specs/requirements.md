# System Requirements Specification (SRS)

- **Project:** `vixygrey-server`
- **Status:** Baseline (Rev 3 + Design Review Remediation + ADR-0018 Rust Tooling + ADR-0019 `rclone crypt` + ADR-0020 NixOS Host + ADR-0021 Services, VPN-Only Surface & Dracula-Sakura Theme)
- **Target Region:** `us-west-2` (primary), `us-east-2` (photo and drive replicas)
- **Precedence:** Normative for acceptance criteria (see [`AGENTS.md`](../AGENTS.md) §5)
- **References:** [`specs/design.md`](./design.md), [`specs/adr/README.md`](./adr/README.md), [`OVERVIEW.md`](../OVERVIEW.md)

---

## 1. Purpose, Scope, and Conventions

### 1.1 System Purpose

`vixygrey-server` (host **`yozakura`**) replaces commercial cloud services (mail, calendar, contacts, tasks, encrypted cloud drive and cold archives, photo backup, private Git hosting including Obsidian vault and `chezmoi` dotfiles, password/secret sync, push notifications, RSS, shell history sync, private DNS, and VPN egress) with modular, open-source services running on a single hardened AWS Graviton (`t4g.medium`, with a Phase 5 sizing check for `t4g.small`) instance. AWS resources are provisioned declaratively with AWS CDK (TypeScript), and the host runs **NixOS** configured by a flake in this repository (`ADR-0020`, `ADR-0021`), using 100% native NixOS service modules with zero OCI containers required.

### 1.2 Target Client Environment

- **Desktop (Linux / macOS):** Terminal-first environment connecting over split-tunnel WireGuard (with an on-demand full-tunnel profile) and standard protocols (JMAP/IMAP/SMTP, CalDAV/CardDAV including VTODO tasks, Git over SSH, Miniflux native API, Atuin sync, ntfy HTTP/WebSocket), plus direct AWS HTTPS calls for Amazon Bedrock and client-encrypted S3 storage (`rclone crypt`) via AWS IAM Identity Center.
- **Mobile (de-Googled Android / CalyxOS or GrapheneOS):** Connects via the full-tunnel WireGuard app, uses ntfy as its UnifiedPush distributor and agent notification receiver, syncs end-to-end encrypted photos with Ente Photos over VPN, syncs Obsidian vault over HTTPS Git (VPN), reads RSS via Miniflux Fever/Google Reader APIs (VPN), and accesses the Git-synced secret manager (VPN) and on-demand `rclone crypt` drive storage through Termux.

### 1.3 Non-Goals (v1)

1. Multi-AZ high availability or automatic failover beyond EC2 instance auto-recovery and backup restoration.
2. Collaborative real-time office document editing (Google Docs/Sheets equivalent).
3. CI/CD job runners on the host.
4. Anonymity-grade VPN routing (the VPN provides trusted egress and DNS filtering, not anonymity).
5. Multi-tenant public signups or enterprise SSO/OIDC identity management.
6. Regulated data processing (HIPAA/PHI, PCI-DSS).
7. Third-party file sharing and browser-based file management (personal files and cold archives are stored directly in S3 using client-side `rclone crypt` encryption per `ADR-0019`), web photo galleries (Ente is API-only per `ADR-0021`), and a dedicated bookmark server (bookmarks live in the Obsidian vault).

### 1.4 Requirement Conventions

Each requirement carries a stable identifier (`FR-*` for functional requirements, `NFR-*` for non-functional, security, privacy, and operational requirements), priority (`Must`, `Should`), linked ADRs/Design sections, and explicit verification criteria.

---

## 2. Functional Requirements

### 2.1 AWS Infrastructure and Provisioning (`FR-INFRA`)

#### `FR-INFRA-001`: Declarative Multi-Stack CDK Application
- **Priority:** Must
- **References:** SDS §2.1, §2.2; ADR-0010, ADR-0012
- **Description:** The AWS infrastructure must be defined in a TypeScript AWS CDK v2 application (`cdk/`) reading typed configuration from `cdk/config.json` (or an alternate file via `--context configFile=...`, such as `cdk/config.staging.json`). Configuration fields include `accountId`, `domainName`, `bucketPrefix`, `awsRegion`, `sesRegion`, `replicaRegion`, `alertEmail`, `serviceHostnames`, `vpnPeers`, `bedrockRegions`, `monthlyCostBudgetUsd`, and `monthlyBedrockBudgetUsd`. It must synthesize three stacks:
  1. `VixygreyServerStack` deployed to `us-west-2`.
  2. `VixygreyServerReplicaStack` deployed to `us-east-2` owning the cross-region photo and drive replica buckets.
  3. `VixygreyServerHealthStack` deployed to `us-east-1` owning the 3 Route 53 public endpoint health checks, their `us-east-1` CloudWatch alarms, and a `us-east-1` SNS alert topic subscribed to `alertEmail`.
- **Acceptance Criteria:**
  - `npx cdk synth` succeeds without warnings or unresolved environment tokens.
  - `npx cdk deploy --all` provisions all three stacks idempotently from a bootstrapped AWS account.

#### `FR-INFRA-002`: Single-AZ NAT-less IPv4 VPC with S3 Gateway Endpoint
- **Priority:** Must
- **References:** SDS §2.3; ADR-0006
- **Description:** `NetworkingConstruct` must create a dedicated `/24` IPv4 VPC with `maxAzs: 1`, one public subnet, `natGateways: 0`, and no IPv6 CIDR blocks or AAAA records. An S3 Gateway VPC Endpoint must be attached to the public subnet route table so all S3 traffic stays on the AWS network at zero data-transfer cost.
- **Acceptance Criteria:**
  - VPC contains zero NAT gateways and one S3 Gateway Endpoint entry in the public route table.
  - No IPv6 CIDR or IPv6 security group rules exist in the synthesized CloudFormation template.

#### `FR-INFRA-003`: Retained Elastic IP and Public Security Group Allowlist (6 Rules)
- **Priority:** Must
- **References:** SDS §2.3; ADR-0006, ADR-0021
- **Description:** `NetworkingConstruct` must allocate an Elastic IP (`CfnEIP` + `CfnEIPAssociation`) with `RemovalPolicy.RETAIN`. The instance security group must allow inbound IPv4 traffic **only** on 6 public ports (public TCP `22` and public TCP `80` are removed per `ADR-0021`):
  - TCP `25` (`0.0.0.0/0`, Stalwart inbound SMTP)
  - TCP `443` (`0.0.0.0/0`, reverse proxy HTTPS for `mail.<domain>` public JMAP/DAV paths and `ntfy.<domain>` only; TCP only, no UDP `443`)
  - TCP `465`, `587` (`0.0.0.0/0`, Stalwart SMTP submission)
  - TCP `993` (`0.0.0.0/0`, Stalwart IMAPS)
  - UDP `51820` (`0.0.0.0/0`, WireGuard)
- **Acceptance Criteria:**
  - External `nmap -Pn -p- <EIP>` and UDP scan on `51820` show only those 6 ports open/reachable (TCP `22` and `80` are filtered/closed); all other ports are filtered.
  - Replacing the EC2 instance preserves the Elastic IP address.

#### `FR-INFRA-004`: Graviton Compute Instance, Custom NixOS AMI, IMDSv2 Hop Limit, and `/srv` Volume
- **Priority:** Must
- **References:** SDS §2.7, §3.1; ADR-0005, ADR-0008, ADR-0020
- **Description:** `ComputeConstruct` must launch a `t4g.medium` (2 vCPU, 4 GiB RAM, ARM64) instance using the private flake-built NixOS ARM64 AMI ID recorded in `cdk/config.json` (placeholder `ami-0123456789abcdef0` in examples; never relying on public NixOS AMIs that expire after 90 days). The launch template must enforce:
  - `requireImdsv2: true`
  - `httpPutResponseHopLimit: 1` (tightened from `2` because zero OCI containers run on the host; re-raise to `2` only if an OCI container needing IMDSv2 is ever introduced)
  - `creditSpecification: unlimited`
  - Encrypted **30 GB** `gp3` root volume (`/dev/xvda` / `/dev/nvme0n1`) for `/nix` store and system generations
  - Empty or constant UserData (never interpreted as Nix config; `virtualisation.amazon-init.enable = false` inside the AMI)
  - Separate standalone `ec2.Volume` (40 GB `gp3`, encrypted, `RemovalPolicy.RETAIN`, tagged `DlmSnapshot: daily`) attached to the instance, formatted once with label `srv` by a guarded NixOS oneshot if empty, and mounted via `fileSystems."/srv" = { device = "/dev/disk/by-label/srv"; ... }`.
- **Acceptance Criteria:**
  - Instance metadata queries without an IMDSv2 token fail (`HTTP 401`).
  - `virtualisation.amazon-init.enable` is `false`; changing UserData or host Nix modules never causes `amazon-init` evaluation.
  - `/srv` mounts by filesystem label `srv` and persists across deliberate instance replacement with intact pinned UID/GID ownership.

#### `FR-INFRA-006`: Pre-Production Staging Support and IAM Identity Center Governance
- **Priority:** Should
- **References:** SDS §2.1, §2.11, §5.4; ADR-0004, ADR-0019
- **Description:** The CDK app must accept an alternate config file (`cdk/config.staging.json`, gitignored) so infrastructure changes can be tested in a throwaway staging account or subdomain before production rollout. Desktop and mobile AWS access (`BedrockInvoke`, `DriveSync`, and `ArchiveWrite` permission sets) must be defined as IaC (`sso.CfnPermissionSet` when `ssoInstanceArn` is set) and mirrored as exact auditable policy documents under `clients/desktop/`.
- **Acceptance Criteria:**
  - `npx cdk synth -c configFile=config.example.json` synthesizes cleanly with placeholder inputs.
  - The `BedrockInvoke`, `DriveSync`, and `ArchiveWrite` policies enforce least-privilege allowlists and explicit deny guards.

#### `FR-HOST-001`: Flake-Defined NixOS Host, Custom AMI Build, and Pinned Service UIDs/GIDs
- **Priority:** Must
- **References:** SDS §3.1; ADR-0020
- **Description:** The entire host OS and service stack must be defined declaratively by `flake.nix` and `flake.lock` pinned to the current stable NixOS branch (`nixos-26.11`), with single-package version bumps handled strictly via documented overlays in `nix/pkgs/`. All service users must declare pinned static UIDs and GIDs in `nix/hosts/server/users.nix` so `/srv/<service>` ownership survives fresh instance rebuilds. A manual-dispatch CI workflow must build the ARM64 EC2 AMI directly from the flake (`amazon-image` module / `nixos-generators`), upload it via VM Import, and register the private AMI. Every PR touching Nix files must pass `nix fmt -- --check`, `statix check`, `deadnix`, and `nix flake check`.
- **Acceptance Criteria:**
  - `nix flake check`, `nix fmt -- --check`, `statix check`, and `deadnix` pass in CI with zero errors.
  - Every stateful service under `/srv/<service>` maps to an explicit static UID/GID in `nix/hosts/server/users.nix`.
  - A custom AMI built from the flake boots cleanly on `t4g.medium` with SSM Session Manager online and `virtualisation.amazon-init.enable = false`.

#### `FR-HOST-002`: CI-Built Signed S3 Binary Cache and Pull-Based `Selfhost-Switch` Deploys
- **Priority:** Must
- **References:** SDS §2.12, §3.1; ADR-0020
- **Description:** The 4 GiB EC2 host must **never** evaluate or build its own NixOS configuration. On merge to `main`, an ARM64 GitHub Actions runner must build `.#nixosConfigurations.server.config.system.build.toplevel`, sign the store paths using a binary-cache signing key (private key in GitHub Actions secret; public key in `nix.settings.trusted-public-keys`), copy the closure to `s3://${bucketPrefix}-nix-cache?region=us-west-2`, assume a CDK-provisioned GitHub OIDC role restricted strictly to `repo:vixygrey/vixygrey-server-setup:ref:refs/heads/main`, write the built store path to SSM `/vixygrey-server/deploy/system-path`, and trigger SSM Run Command document `Selfhost-Switch` on instances tagged `selfhost=server`. `Selfhost-Switch` must realize the signed closure from S3 via the instance profile, update `/nix/var/nix/profiles/system`, execute `<path>/bin/switch-to-configuration switch`, and report success or failure to ntfy `/alerts`.
- **Acceptance Criteria:**
  - Merging a Nix module change to `main` converges the running EC2 instance without modifying CloudFormation or replacing the EC2 instance.
  - Unsigned or tampered store paths in S3 are rejected by Nix signature verification (`trusted-public-keys`).
  - `Selfhost-Switch` posts a confirmation or failure alert to ntfy `/alerts`.

#### `FR-HOST-003`: Profile Generation Rollback and Scheduled Kernel-Diff Reboot
- **Priority:** Must
- **References:** SDS §3.1, §5.3; ADR-0020
- **Description:** The host must retain the last 10 bootable NixOS generations (`boot.loader.*.configurationLimit = 10`), keep `system.autoUpgrade` disabled (all updates flow through reviewed `flake.lock` PRs), and support deterministic rollback to the previous generation via a documented SSM Run Command. When a deployed generation updates the Linux kernel (`/run/booted-system/kernel` differs from `/run/current-system/kernel`), a scheduled reboot must occur only in the post-backup maintenance window (`05:30 UTC`) and respect backup inhibitor locks.
- **Acceptance Criteria:**
  - Executing the documented SSM rollback command switches the host back to generation `N-1` cleanly without rebuilding.
  - A non-kernel switch does not schedule a reboot; a kernel-updating switch schedules reboot for `05:30 UTC` outside the `03:15 UTC` backup and `04:00 UTC` DLM windows.
---

### 2.2 Object Storage and Replication (`FR-STORAGE`)

#### `FR-STORAGE-001`: Primary Server-Accessed S3 Buckets with Non-Identifying Prefix
- **Priority:** Must
- **References:** SDS §2.4; ADR-0009, ADR-0018, ADR-0019
- **Description:** `StorageConstruct` must create three server-accessed primary buckets in `us-west-2` using a dot-free, non-identifying `bucketPrefix` from config (for example `vg-000000` in examples) so bucket names neither break virtual-hosted-style TLS nor leak the apex domain:
  1. `${bucketPrefix}-ente-photos` (Ente encrypted object store)
  2. `${bucketPrefix}-mail-blobs` (Stalwart message body and attachment blob store)
  3. `${bucketPrefix}-ec2-backups` (`rustic`/`restic` backup repository)
  All three buckets must enforce `BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`, `enforceSSL: true`, `versioned: true`, `RemovalPolicy.RETAIN`, noncurrent version expiration after 30 days, and incomplete multipart upload abortion after 7 days. `${bucketPrefix}-ec2-backups` must remain in S3 Standard with no Glacier transition. Client-only file buckets (`-drive` and `-archive`) are defined separately in `FR-STORAGE-004` and `FR-STORAGE-005` and are inaccessible to the EC2 instance role.
- **Acceptance Criteria:**
  - None of the bucket names contain dots (`.`) or the apex domain name.
  - All three buckets reject unencrypted HTTP requests and public ACL/policy assignments.
  - Lifecycle rules for 30-day noncurrent expiration and 7-day incomplete multipart abort are active on all three buckets.

#### `FR-STORAGE-002`: Ente Photos Bucket CORS Policy (Conditional Desktop Electron Only)
- **Priority:** Must
- **References:** SDS §2.4; ADR-0021
- **Description:** Because Ente web apps (`photos.`, `albums.`) are dropped (`ADR-0021`), web browser CORS rules are removed from `${bucketPrefix}-ente-photos`. During Phase 4 (`T4.1`), verify whether the Ente Electron desktop app requires a single narrow CORS rule for direct presigned S3 PUT uploads (`ente/ente#1853`); if required, retain only that narrow rule and record the verification in `ADR-0021` `## Outcome`.
- **Acceptance Criteria:**
  - `${bucketPrefix}-ente-photos` carries zero `photos.<domain>` or `albums.<domain>` CORS origins.
  - Direct uploads from both Ente mobile and desktop apps succeed against `${bucketPrefix}-ente-photos`, with CORS status documented in `ADR-0021` `## Outcome`.

#### `FR-STORAGE-003`: Cross-Region Photo and Drive Replication to `us-east-2`
- **Priority:** Must
- **References:** SDS §2.4; ADR-0012, ADR-0019
- **Description:** `VixygreyServerReplicaStack` in `us-east-2` must provision two replica buckets (`${bucketPrefix}-ente-photos-replica` and `${bucketPrefix}-drive-replica`), each with `BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`, `enforceSSL: true`, `versioned: true`, `RemovalPolicy.RETAIN`, and a 90-day noncurrent version expiration lifecycle rule. `StorageConstruct` must configure S3 Cross-Region Replication from `${bucketPrefix}-ente-photos` -> `${bucketPrefix}-ente-photos-replica` and from `${bucketPrefix}-drive` -> `${bucketPrefix}-drive-replica` (replicating drive objects as `INTELLIGENT_TIERING`) using dedicated `s3.amazonaws.com` service IAM roles. Delete-marker replication must be disabled on both rules, and neither `EC2-VixygreyServer-Role` nor device permission sets may have any permissions on either replica bucket.
- **Acceptance Criteria:**
  - Objects uploaded to `${bucketPrefix}-ente-photos` and `${bucketPrefix}-drive` replicate automatically to `${bucketPrefix}-ente-photos-replica` and `${bucketPrefix}-drive-replica` respectively.
  - Deleting an object in either primary bucket does not replicate a delete marker to its replica.
  - Listing either replica bucket using the EC2 instance profile or the desktop `DriveSync` / `ArchiveWrite` permission sets fails with `AccessDenied`.

#### `FR-STORAGE-004`: Client-Encrypted Direct Drive Bucket (`${bucketPrefix}-drive`)
- **Priority:** Must
- **References:** SDS §2.4; ADR-0019
- **Description:** `StorageConstruct` must provision `${bucketPrefix}-drive` in `us-west-2` with `BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`, `enforceSSL: true`, `versioned: true`, `RemovalPolicy.RETAIN`, and zero CORS rules. Lifecycle policies must transition current objects to `INTELLIGENT_TIERING` at day 0 (so large media objects tier down automatically while small documents under 128 KB stay in the frequent tier), expire noncurrent versions after 30 days, and abort incomplete multipart uploads after 7 days. The bucket is replicated to `${bucketPrefix}-drive-replica` (`FR-STORAGE-003`) and holds two top-level logical prefixes under `rclone crypt`: `docs/` (scheduled two-way desktop sync, on-demand phone access) and `media/` (write-once streaming/copy on demand, excluded from bisync). `EC2-VixygreyServer-Role` must have **zero** IAM statements referencing this bucket.
- **Acceptance Criteria:**
  - CDK Jest tests confirm `${bucketPrefix}-drive` enforces `BLOCK_ALL`, `S3_MANAGED`, `enforceSSL`, versioning, `RETAIN`, day-0 `INTELLIGENT_TIERING`, 30-day noncurrent expiry, 7-day multipart abort, zero CORS, and replication to `${bucketPrefix}-drive-replica` with delete-marker replication off.
  - `EC2-VixygreyServer-Role` IAM policy contains zero references to `${bucketPrefix}-drive` or `${bucketPrefix}-drive-replica`.

#### `FR-STORAGE-005`: Cold Archive Bucket with S3 Object Lock (`${bucketPrefix}-archive`)
- **Priority:** Must
- **References:** SDS §2.4; ADR-0019
- **Description:** `StorageConstruct` must provision `${bucketPrefix}-archive` in `us-west-2` with `BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`, `enforceSSL: true`, `versioned: true`, `RemovalPolicy.RETAIN`, and **S3 Object Lock** enabled at bucket creation time (`objectLockEnabled: true`, `objectLockDefaultRetention: ObjectLockRetention.governance(Duration.days(365))`). Objects are uploaded directly with storage class `DEEP_ARCHIVE` (180-day minimum billing, multi-hour restore). Lifecycle rules expire noncurrent versions after the retention period ends (366 days) and abort incomplete multipart uploads after 7 days. Cross-region replication is intentionally omitted by default (Deep Archive already spans multiple AZs). `EC2-VixygreyServer-Role` and phone credentials must have **zero** access to this bucket.
- **Acceptance Criteria:**
  - CDK Jest tests confirm `${bucketPrefix}-archive` sets `ObjectLockEnabled: true` with 365-day `GOVERNANCE` default retention at creation time, `BLOCK_ALL`, `S3_MANAGED`, `enforceSSL`, versioning, `RETAIN`, and 7-day multipart abort.
  - Attempting to delete or overwrite a locked archive object using desktop `ArchiveWrite` credentials fails with `AccessDenied`.
---

### 2.3 Network, Firewall, VPN, and Access Control (`FR-NET`)

#### `FR-NET-001`: WireGuard VPN Hub and Peer Profiles
- **Priority:** Must
- **References:** SDS §3.3, §5.3; ADR-0001
- **Description:** The host must run WireGuard (`wg-quick@wg0.service`) on `10.8.0.1/24` listening on UDP `51820`, with `net.ipv4.ip_forward=1` and nftables masquerading for `10.8.0.0/24` strictly on the uplink interface. Server and peer keys must be generated once (`scripts/gen-wireguard.sh`), stored in `.secrets/clients/` (gitignored) and SSM (`/vixygrey-server/wireguard/*`), and never regenerated on reboot or restore. Peers must be allocated as:
  - `10.8.0.2/32`: Phone (full tunnel with per-app streaming exclusions, DNS `10.8.0.1`)
  - `10.8.0.3/32`: Desktop (default split-tunnel profile `AllowedIPs = 10.8.0.0/24` and secondary full-tunnel profile `AllowedIPs = 0.0.0.0/0`, DNS `10.8.0.1`)
  - `10.8.0.4/32`: Spare / recovery peer stored offline
- **Acceptance Criteria:**
  - Desktop and phone peers complete WireGuard handshakes and reach `10.8.0.1`.
  - Full-tunnel peer internet traffic masquerades out through the uplink ENI with AWS source/destination check remaining enabled.
  - VPN traffic destined to local containers (`10.8.0.1:443`) is **not** masqueraded, preserving the peer's `10.8.0.x` source IP for Caddy.

#### `FR-NET-002`: Declarative NixOS `nftables` Firewall and Bind Address Isolation
- **Priority:** Must
- **References:** SDS §3.2; ADR-0016, ADR-0020, ADR-0021
- **Description:** NixOS `networking.nftables` must declaratively own the entire host ruleset with default `drop` on `input` and `forward` (zero public container DNAT):
  - `input`: accept `established,related`, `iif lo`, `iif wg0 ip saddr 10.8.0.0/24` (host `sshd` on `10.8.0.1:2222`, `soft-serve` SSH on `10.8.0.1:22`, Blocky DNS on `10.8.0.1:53`, reverse proxy VPN listener on `:443`), public TCP `25`, `443`, `465`, `587`, `993`, public UDP `51820` (WireGuard), and rate-limited essential ICMP. Public TCP `22` and TCP `80` are dropped. Everything else is dropped.
  - `forward`: accept `established,related` and VPN egress (`iif wg0 oif "${uplinkInterface}"`) only.
  - `postrouting`: masquerade `ip saddr 10.8.0.0/24` strictly on the uplink interface (`oifname "${uplinkInterface}"`), never on `wg0` or loopback.
  - Host `sshd` (`services.openssh`) must bind strictly to `10.8.0.1:2222` ordered after `wg0`. `soft-serve` SSH must bind strictly to `10.8.0.1:22` ordered after `wg0`. Blocky (`:53`) must bind strictly to `10.8.0.1`. All backend web services (`soft-serve` HTTP, Miniflux, Ente `museum`, Atuin, ntfy, Stalwart HTTP) bind strictly to `127.0.0.1`.
- **Acceptance Criteria:**
  - External `nmap` confirms only TCP `25`, `443`, `465`, `587`, `993` and UDP `51820` are reachable; external TCP `22` and `80` are filtered.
  - Connecting to `10.8.0.1:22` over WireGuard reaches `soft-serve`; connecting to `10.8.0.1:2222` over WireGuard reaches host `sshd`.
  - VPN traffic hitting `10.8.0.1:443` arrives at the reverse proxy with its `10.8.0.x` source address intact.
  - `ss -tulnp` confirms `sshd` binds `10.8.0.1:2222`, `soft-serve` SSH binds `10.8.0.1:22`, Blocky binds `10.8.0.1:53`, and internal HTTP backends bind `127.0.0.1`.

#### `FR-NET-003`: Split-Horizon DNS and Ad/Tracker Filtering via Blocky (Tagged Hostname Source)
- **Priority:** Must
- **References:** SDS §4.2; ADR-0016, ADR-0019, ADR-0021
- **Description:** Blocky (`services.blocky`) must run on `10.8.0.1:53` (TCP/UDP) ordered after `wg0`. A single canonical hostname list tagged `public` or `vpn` generates both Route 53 public A records and Blocky's `customDNS` map:
  - **Public (`public` tag -> Route 53 A record + Blocky `10.8.0.1`):** `mail`, `ntfy` (plus optional HTTPS `autoconfig` if needed; MX, SPF, DKIM, DMARC, SRV also in Route 53).
  - **VPN-only (`vpn` tag -> Blocky `10.8.0.1` only; zero public Route 53 A records):** `git`, `rss`, `photos-api`, `atuin`.
  - Removed/excluded public records: `git`, `rss`, `photos-api`, `atuin`, `files`, `photos`, `albums`, `links` must not exist in Route 53.
  Upstream resolvers must use DNS-over-HTTPS (Quad9 primary, Cloudflare secondary) with ad/tracker blocklists enabled.
- **Acceptance Criteria:**
  - Every public and VPN hostname resolves to `10.8.0.1` via `dig @10.8.0.1`.
  - `dig @1.1.1.1` resolves `mail.<domain>` and `ntfy.<domain>` to `<EIP>`, and returns `NXDOMAIN` for `git.<domain>`, `rss.<domain>`, `photos-api.<domain>`, `atuin.<domain>`, `files.<domain>`, `photos.<domain>`, `albums.<domain>`, and `links.<domain>`.
  - Known ad/tracking domains queried against `10.8.0.1` return `0.0.0.0` or `NXDOMAIN`.

#### `FR-NET-004`: Reverse Proxy Wildcard DNS-01 TLS Termination, VPN-Only Routing, and Themed Error Pages
- **Priority:** Must
- **References:** SDS §4.3, Appendix A; ADR-0016, ADR-0018, ADR-0020, ADR-0021
- **Description:** The reverse proxy (`services.caddy` with Route 53 DNS-01 via `pkgs.caddy.withPlugins` or NixOS `security.acme` `dnsProvider = "route53"`, and `httpPort = null`; Ferron deferred in SDS Appendix A) must terminate HTTPS strictly on `:443/tcp` (no port `80`, no UDP `443`) using a **wildcard `*.<domain>` certificate** (plus apex if needed) obtained via ACME DNS-01 on Route 53 using the same `_acme-challenge.*` `TXT`-only IAM scope as Stalwart. Client IP matching must derive strictly from the TCP peer (spoofed `X-Forwarded-For` headers never satisfy the VPN allowlist). Routing rules must enforce:
  - **Public hosts (with VPN-gated admin paths returning `404` off-VPN):**
    - `mail.<domain>`: allowlist only `/.well-known/*`, `/jmap*`, `/dav/*`, `/auth/*`, and `/healthz/live` (unauthenticated Stalwart liveness probe for Route 53 health check) off-VPN (plus `301` redirects from `/.well-known/caldav` and `/.well-known/carddav` to Stalwart DAV paths); restrict Stalwart web admin (`/admin*`, `/`) to `10.8.0.0/24`.
    - `ntfy.<domain>`: public for UnifiedPush and token-authenticated agent/alert delivery (supporting long-lived WebSocket/SSE streams >= 1 hour).
  - **VPN-only hosts (return `404` for any client outside `10.8.0.0/24`):**
    - `git.<domain>` -> `soft-serve` HTTP (`127.0.0.1:23232`, HTTPS Git for clients such as Obsidian mobile).
    - `rss.<domain>` -> Miniflux (`127.0.0.1:8081`; Stalwart HTTP owns `127.0.0.1:8080`, enforced by `nix/lib/ports.nix`).
    - `photos-api.<domain>` -> Ente `museum` API (`127.0.0.1:8082`, unbuffered streaming uploads/downloads).
    - `atuin.<domain>` -> Atuin sync server (`127.0.0.1:8888`).
  - Static Dracula-Sakura HTML error pages (`403`, `404`, `502`, maintenance) generated from `palette.json` with zero external assets.
  The active reverse proxy configuration must be validated non-interactively in CI with a command that exits non-zero on error.
- **Acceptance Criteria:**
  - Certificate Transparency logs show only `*.<domain>` (and `mail.<domain>` for Stalwart), never `git.`, `rss.`, `photos-api.`, or `atuin.`.
  - Off-VPN requests (including with spoofed `X-Forwarded-For: 10.8.0.3` and explicit `Host:` headers) to `mail.<domain>/admin`, `git.<domain>`, `rss.<domain>`, `photos-api.<domain>`, and `atuin.<domain>` return HTTP `404` rendered in the Dracula-Sakura error page.
  - On-VPN requests to those endpoints succeed; port `80` is closed.
  - CI validates the rendered proxy config cleanly and fails on syntax errors.
---

### 2.4 Application Services (`FR-SVC`)

#### `FR-SVC-001`: `soft-serve` VPN-Only Git Hosting (Secrets, Obsidian Vault, `chezmoi`, Private Repos)
- **Priority:** Must
- **References:** SDS §4.4; ADR-0013, ADR-0015, ADR-0020, ADR-0021
- **Description:** Native `services.soft-serve` (`0.12.4`) must replace Forgejo and host the owner's private Git repositories, encrypted secret manager sync repository, Obsidian vault, and `chezmoi` dotfiles repository (moving the vault and dotfiles off GitHub):
  - **Listeners & Access:** SSH on `10.8.0.1:22` (VPN-only), HTTP on `127.0.0.1:23232` (proxied at `https://git.<domain>` over VPN for token-authenticated HTTPS Git, e.g. Obsidian mobile), `git-daemon` disabled (`git.enabled = false`), anonymous access `no-access`. State (SQLite DB + bare repos) resides in `/srv/soft-serve` with pinned UID/GID.
  - **Per-Device User Isolation:** Owner holds admin access; **one `soft-serve` user per device** is provisioned and added as a read-write collaborator **only** on the repositories that device needs (e.g. phone receives secrets + Obsidian vault, not `chezmoi`). Revoking a lost device deletes that user.
  - **Server-Side Hooks:** A flake-managed `pre-receive` hook rejects non-fast-forward updates and ref deletions on the default branch of the secrets repository, Obsidian vault, and `chezmoi` repository (tested in CI against a throwaway bare repo). An optional `post-receive` mirror hook pushes selected allowlisted repos to GitHub (disabled by default).
  - **Welcome Banner:** The `config` repository README includes a 🌸 Dracula-Sakura banner and repository index.
- **Acceptance Criteria:**
  - External connections to `<EIP>:22` fail; SSH on `10.8.0.1:22` and HTTPS Git on `https://git.<domain>` succeed over WireGuard.
  - A phone device user can push to the secrets repo and Obsidian vault but receives permission denied on `chezmoi` and other private repos.
  - `git push --force` and default branch deletion against the secrets, vault, and `chezmoi` repos are rejected by the `pre-receive` hook (verified in CI and on host).
  - When WireGuard is disconnected, Git clients fail cleanly without any public fallback.

#### `FR-SVC-002`: Stalwart 1.x Mail, Calendar, Contacts, CalDAV Tasks (VTODO), and Amazon SES Relay
- **Priority:** Must
- **References:** SDS §2.8, §4.6; ADR-0002, ADR-0009, ADR-0011, ADR-0020, ADR-0021
- **Description:** Native `services.stalwart` pinned to the **1.x** stable stream (via `nix/pkgs/` overlay if `nixos-26.11` lags) serves SMTP (`:25`), Submission (`:465`, `:587`), IMAPS (`:993`), JMAP, CalDAV (events + **VTODO task lists**), and CardDAV (`127.0.0.1:8080` behind the reverse proxy):
  - **Declarative Configuration:** `/etc/stalwart/config.json` defines the RocksDB data store (`/srv/stalwart/data`), while runtime objects (`Domain`, `SystemSettings`, `BlobStore`, `DnsServer`, `AcmeProvider`, `MtaRoute`, `DataRetention`, `Account` internal relay user `ente@`, default CalDAV task list, and `Auto-ban`) are applied idempotently.
  - **Certificates:** Stalwart obtains TLS certificates for `mail.<domain>` via ACME DNS-01 against Route 53 with IAM permissions restricted to `_acme-challenge.*` `TXT` records.
  - **Storage:** Message bodies and blobs are stored in S3 (`${bucketPrefix}-mail-blobs`, `verifyAfterWrite: false`), while metadata/config/indexes remain in RocksDB under `/srv/stalwart/data`.
  - **Outbound Relay & DNS:** Outbound mail relays through Amazon SES (`email-smtp.us-west-2.amazonaws.com:587` with STARTTLS) signed by SES Easy DKIM (without double-signing). `DnsMailConstruct` provisions MX (`10 mail.<domain>`), apex SPF (`v=spf1 include:amazonses.com -all`), `_dmarc` TXT, SES Easy DKIM CNAMEs, `bounce.<domain>` MAIL FROM records, and SRV records (`_caldavs._tcp`, `_carddavs._tcp`, `_imaps._tcp`, `_submissions._tcp`).
  - **CalDAV Tasks (`ADR-0021` §6.1):** Provision a default VTODO task list on Stalwart CalDAV; client docs specify protocol/endpoint only (`ADR-0011`). Verify VTODO compatibility on the pinned Stalwart 1.x version and record in `ADR-0021` `## Outcome`.
- **Acceptance Criteria:**
  - Outbound test email to an external recipient passes SPF, DKIM, and DMARC alignment checks.
  - Inbound email from an external provider is stored in `${bucketPrefix}-mail-blobs` and readable over JMAP and IMAPS (`:993`).
  - CalDAV and CardDAV clients discover endpoints via `/.well-known/` or SRV records and sync events, contacts, and VTODO tasks.

#### `FR-SVC-004`: Ente API-Only End-to-End Encrypted Photos on S3 (VPN-Only)
- **Priority:** Must
- **References:** SDS §4.8; ADR-0003, ADR-0012, ADR-0020, ADR-0021
- **Description:** Native `services.ente` (`museum` API server only; web apps dropped) must run on `yozakura` behind the reverse proxy at VPN-only `https://photos-api.<domain>`, backed by the shared pinned `services.postgresql` (`postgresql_16`, state in `/srv/postgresql`) and S3 bucket `${bucketPrefix}-ente-photos`. `museum.yaml` sets the API origin to `https://photos-api.<domain>`, removes `apps.public-albums` and web origins, loads secrets (`key.encryption`, `key.hash`, `jwt.secret`, Postgres password, SMTP credentials) from `/run/secrets`, and relays login OTP emails through local Stalwart `:587`. S3 authentication tests the EC2 instance profile first (`ADR-0003`), falling back to scoped IAM user `ente-s3` only if required, with the empirical result recorded in `ADR-0003` `## Outcome`.
- **Acceptance Criteria:**
  - Mobile and desktop Ente apps authenticate against `https://photos-api.<domain>` over WireGuard and upload encrypted photos to `${bucketPrefix}-ente-photos` (which replicate to `${bucketPrefix}-ente-photos-replica` in `us-east-2`).
  - `photos.<domain>` and `albums.<domain>` do not exist in DNS or proxy routing; off-VPN requests to `photos-api.<domain>` return `404`.

#### `FR-SVC-005`: `ntfy` Push Notifications, UnifiedPush Distributor, and `agents` / `digest` Topics
- **Priority:** Must
- **References:** SDS §4.5; ADR-0020, ADR-0021
- **Description:** Native `services.ntfy-sh` (`2.38.3`) must serve public `https://ntfy.<domain>` via the reverse proxy and bind loopback `127.0.0.1:2586` for local host alerts. State lives in SQLite under `/srv/ntfy`. Because `ntfy` validates access tokens in plaintext (only passwords are bcrypt), all `NTFY_AUTH_USERS`, `NTFY_AUTH_ACCESS`, and `NTFY_AUTH_TOKENS` values are delivered via `services.ntfy-sh.environmentFile = "/run/secrets/ntfy.env"` (never in `services.ntfy-sh.settings` or `/nix/store`), enforcing `auth-default-access: deny-all` with:
  - `*:up*:write-only` for anonymous UnifiedPush delivery.
  - `server` user with write-only access to `alerts` and `digest` (token from `/vixygrey-server/secrets/ntfy/server_token`).
  - `desktop` user with write-only access strictly to `agents` and `alerts` (covering both AI harness pushes and desktop `rclone bisync` failure notifications; revocable token stored in `/vixygrey-server/secrets/ntfy/desktop_token`, never in Git or `/nix/store`, with the client's copy in the owner's secret manager) and read access for the owner's phone user. Convention: project-prefixed titles, priorities `default` (done), `high` (needs input), `urgent` (failed), tags 🌸 `cherry_blossom` (done / digest), ❓ (needs input), 🦇 `bat` (failed), and optional click URL.
- **Acceptance Criteria:**
  - Unauthenticated reads or writes to arbitrary topics are rejected (`HTTP 401`/`403`).
  - Unauthenticated `POST` to `/up1234567890` succeeds for UnifiedPush delivery.
  - Authenticated `POST` to `http://127.0.0.1:2586/alerts` and `/digest` using the `server` token, and external `POST` to `https://ntfy.<domain>/agents` and `/alerts` using the write-only `desktop` token, deliver notifications with the configured tags and priorities; zero tokens appear in `/nix/store`.
#### `FR-SVC-006`: Miniflux VPN-Only RSS Reader (Replacing FreshRSS; Linkding Dropped)
- **Priority:** Must
- **References:** SDS §4.7; ADR-0020, ADR-0021
- **Description:** Native `services.miniflux` (`2.3.6`) must serve RSS exclusively over WireGuard at `https://rss.<domain>` (`127.0.0.1:8081`, distinct from Stalwart HTTP `:8080`), using its own database and role on the shared pinned `services.postgresql` (`postgresql_16`, Unix socket `/run/postgresql`) and loading admin credentials from `/run/secrets/miniflux-admin` (`adminCredentialsFile`). Miniflux must expose its native API (desktop client) alongside Fever and Google Reader APIs (mobile client). A post-switch provisioning step must idempotently apply the Nix-generated Dracula-Sakura custom stylesheet to the owner's user via the Miniflux API. Linkding is dropped (bookmarks live in the Obsidian vault).
- **Acceptance Criteria:**
  - Desktop client syncs feeds over VPN via Miniflux's native API; mobile client syncs via Fever or Google Reader API.
  - Off-VPN requests to `rss.<domain>` return `404`; `links.<domain>` does not exist.
  - Re-running `Selfhost-Switch` keeps the Dracula-Sakura custom CSS applied idempotently.

#### `FR-SVC-009`: Atuin VPN-Only End-to-End Encrypted Shell History Sync
- **Priority:** Must
- **References:** SDS §4.9; ADR-0020, ADR-0021
- **Description:** Native `services.atuin` (`18.26.0`) must run exclusively over WireGuard at `https://atuin.<domain>` (`127.0.0.1:8888`, `openFirewall = false`), backed by its own local database on the shared pinned `services.postgresql` (`database.createLocally = true`, `postgresql:///atuin?host=/run/postgresql`, automatically included in nightly `pg_dumpall`). `openRegistration` must be set to `false` once the owner's account is created. All shell history is end-to-end encrypted on clients; the Atuin encryption key resides exclusively on devices, in the Git-synced secret manager, and in the offline escrow runbook (`docs/runbooks/crypt-key-escrow.md`), never on the server or in SSM.
- **Acceptance Criteria:**
  - Authenticated desktop shells sync encrypted history over WireGuard against `https://atuin.<domain>`.
  - New unauthenticated registration attempts are rejected (`openRegistration = false`).
  - Off-VPN requests to `atuin.<domain>` return `404`.

#### `FR-SVC-008`: Desktop Amazon Bedrock Integration
- **Priority:** Must
- **References:** SDS §2.7, §5.4; ADR-0004
- **Description:** AI coding harnesses on the desktop must authenticate directly to Amazon Bedrock using short-lived AWS IAM Identity Center credentials (`aws sso login --profile bedrock`). The `BedrockInvoke` permission set must grant `bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream`, `bedrock:Converse`, and `bedrock:ConverseStream` on target cross-region inference-profile ARNs and underlying foundation-model ARNs in `bedrockRegions`. The EC2 instance role (`EC2-VixygreyServer-Role`) must have zero Bedrock permissions.
- **Acceptance Criteria:**
  - Desktop CLI invokes configured Bedrock inference profiles using the SSO profile.
  - `EC2-VixygreyServer-Role` IAM policy contains no `bedrock:*` statements.

---

### 2.6 Host Operations, Weekly Digest, Health Checks, and Theme (`FR-OPS`, `FR-THEME`)

#### `FR-OPS-001`: Unified `yozakura` Rust Host Binary (`secrets`, `digest`, `motd`)
- **Priority:** Must
- **References:** SDS §3.4, §5.2; ADR-0018, ADR-0020, ADR-0021
- **Description:** The repository's Rust crate (`agent/`, static `aarch64-unknown-linux-musl` binary packaged via Nix as **`yozakura`**, rustls-only with zero OpenSSL and redacting `Debug` secret types) must provide three subcommands:
  1. `yozakura secrets`: Fetch `/vixygrey-server/secrets/*` recursively from SSM Parameter Store (paginated, decrypted, isolated from CI-writable `/vixygrey-server/deploy/*`) and atomically materialize each secret to tmpfs `/run/secrets/<name>` (`0400`, owned by the consuming pinned service user).
  2. `yozakura digest`: Executed weekly by a NixOS systemd timer (Sunday evening owner time, expressed in UTC) to post a Markdown report to ntfy topic `digest` (🌸 `cherry_blossom` tag, `default` priority) covering: last backup snapshot timestamp/size + weekly `rustic`/`restic` verify result, `/` & `/srv` & `/nix/store` usage, wildcard and Stalwart cert days-to-expiry, CloudWatch alarm states, Cost Explorer month-to-date spend and forecast highlighting AWS Marketplace / Bedrock (`H3`), S3 `BucketSizeBytes`, current NixOS generation & flake revision, and whether a `flake.lock` update PR is open. Uses read-only instance-role IAM grants `ce:GetCostAndUsage`, `ce:GetCostForecast`, `cloudwatch:GetMetricData`, and `cloudwatch:DescribeAlarms`.
  3. `yozakura motd`: Generates the dynamic plain-ANSI login screen on SSH sessions (`10.8.0.1:2222`): 🌸 header, service up/down status (rose = up, red = down), last backup age, disk usage, and current NixOS generation (no images).
- **Acceptance Criteria:**
  - `cargo test`, `cargo clippy -- -D warnings`, `cargo deny check`, and `cargo audit` pass in CI with zero OpenSSL crates.
  - Manual invocation of `yozakura digest` delivers a complete Markdown summary to ntfy topic `digest`.
  - Logging into `yozakura` over `10.8.0.1:2222` renders the plain-ANSI `yozakura motd` summary cleanly.

#### `FR-OPS-002`: Route 53 Public Endpoint Health Checks (`VixygreyServerHealthStack` in `us-east-1`)
- **Priority:** Must
- **References:** SDS §2.2, §2.9; ADR-0021
- **Description:** `VixygreyServerHealthStack` (deployed to `us-east-1`, where Route 53 publishes health-check CloudWatch metrics) must provision three Route 53 health checks monitoring the only public endpoints, each paired with a `us-east-1` CloudWatch alarm routing to a `us-east-1` SNS topic subscribed to `alertEmail`:
  1. HTTPS health check on `https://mail.<domain>/healthz/live` (unauthenticated Stalwart liveness probe returning `200`, explicitly allowlisted in Caddy).
  2. TCP health check on `mail.<domain>:25`.
  3. HTTPS health check on `https://ntfy.<domain>/v1/health`.
  VPN-only services remain monitored internally via `OnFailure=notify-ntfy@%n.service` and `yozakura digest`.
- **Acceptance Criteria:**
  - CDK Jest tests assert `VixygreyServerHealthStack` synthesizes in `us-east-1` with all three Route 53 health checks (`/healthz/live`, TCP `25`, `/v1/health`), CloudWatch alarms, and SNS email subscription.
  - All three health checks report `Healthy` after deployment (verified on staging).

#### `FR-THEME-001`: Dracula-Sakura Theme and `yozakura` Host Identity
- **Priority:** Must
- **References:** SDS §4.10; ADR-0021
- **Description:** Host identity and every themable surface must derive from a single pinned flake input (`github:vixygrey/vixygrey-linux-setup`, reading `theme/palette.json`: `bg #282a36`, `panel #323448`, `fg #f8f8f2`, `rose #ff9fe3`, `blush #ffc2ec`, `lilac #d4b2ff`, `mint #8af7cf`, `peach #ffcf93`, `red #ff7aa8`, `yellow #fff0a8`, `comment #8a88c7`) with zero hard-coded colors in Nix modules:
  - Hostname `networking.hostName = "yozakura"` (prefixing CloudWatch alarms `yozakura-*`, ntfy titles, and WireGuard peer comments).
  - Admin shell via Home Manager applying the owner's Starship, `btop`, and `bat` Dracula-Sakura configs from the same flake input.
  - Dynamic ANSI login banner (`yozakura motd`).
  - Proxy static HTML error pages (`403`, `404`, `502`, maintenance) generated from `palette.json` with zero external assets.
  - Miniflux custom stylesheet generated from `palette.json` and applied idempotently.
  - ntfy tag conventions (🌸 `cherry_blossom`, 🦇 `bat`, ❓) and `soft-serve` welcome README banner.
- **Acceptance Criteria:**
  - Grep over `nix/` confirms color hex codes are sourced exclusively from `builtins.fromJSON` of the pinned `linux-setup` `theme/palette.json`.
  - Proxy `404` page, Miniflux CSS, admin shell prompt, `yozakura motd`, and `soft-serve` welcome README render in the Dracula-Sakura palette with zero external assets.

#### `FR-CLIENT-001`: Zero-Knowledge `rclone crypt` Direct-to-S3 Sync, Media Streaming, and Cold Archive
- **Priority:** Must
- **References:** SDS §2.11, §4.9, §5.3; ADR-0013, ADR-0019
- **Description:** Client devices must access S3 directly over HTTPS (outside the WireGuard tunnel) using two independent `rclone crypt` remotes (`drive-crypt` wrapping `${bucketPrefix}-drive` and `archive-crypt` wrapping `${bucketPrefix}-archive`), each configured with `filename_encryption = standard`, `directory_name_encryption = true`, and distinct password + salt (`password2`):
  - **Desktop Documents:** Scheduled two-way sync every 10 minutes via user-level systemd timer or launchd running `rclone bisync` between local docs and `drive-crypt:docs` with `--check-access`, `--max-delete 10`, `--resilient`, `--recover`, and `--conflict-resolve none` (preserving both versions on conflict). First-time initialization runs `--resync --dry-run` followed by `--resync`. Timer failures alert ntfy `/alerts` via a device-scoped token.
  - **Desktop Media:** Excluded from bisync; accessed via `rclone mount drive-crypt:media --vfs-cache-mode full` or ad-hoc `rclone copy`.
  - **Desktop Archives:** Uploaded via `rclone copy <zip> archive-crypt:<path> --s3-storage-class DEEP_ARCHIVE`; restored via `rclone backend restore` followed by `rclone copy` once Glacier thaw finishes.
  - **Phone (Termux):** On-demand `rclone copy` and `rclone ls` against `drive-crypt:` only; no background sync and zero archive access.
- **Acceptance Criteria:**
  - Objects listed directly in `s3://${bucketPrefix}-drive` and `s3://${bucketPrefix}-archive` show only encrypted filenames and ciphertext payloads.
  - Initial desktop `rclone bisync --resync` and subsequent scheduled runs sync documents cleanly and preserve both copies on simulated conflicting edits.
  - Uploading a zipped archive with `--s3-storage-class DEEP_ARCHIVE` succeeds, and a `rclone backend restore` + download test recovers the verified archive.

---

## 3. Non-Functional, Security, Privacy, and Operational Requirements

### 3.1 Security and Credential Hygiene (`NFR-SEC`)

#### `NFR-SEC-001`: Zero Plaintext Secrets or Identifying Metadata in Repository
- **Priority:** Must
- **References:** AGENTS.md §2; SDS §2.5, §3.3, §5.3; ADR-0020, ADR-0021
- **Description:** No secret, private key, password, token, real domain name, real AWS account ID, Elastic IP, private AMI ID, or hosted zone ID may appear in CDK source code, Nix flake files, client examples, commits, or PR descriptions (and no `sops-nix`/`agenix` encrypted blobs in this public repo). All server secrets must be seeded once into AWS SSM Parameter Store as `SecureString` parameters under `/vixygrey-server/secrets/*` (isolated from CI-writable `/vixygrey-server/deploy/*`) via `scripts/seed-secrets.sh` (without printing secrets to terminal scrollback), and materialized at boot by `selfhost-secrets.service` (`yozakura secrets`) into tmpfs `/run/secrets/` with permissions `0400` owned by each consuming pinned service user. All local generated key material and rendered WireGuard client profiles must live exclusively under `.secrets/` (gitignored).
- **Acceptance Criteria:**
  - CI `gitleaks` and `scripts/check-privacy.sh` pass with zero findings on every commit and PR.
  - Every file under `/run/secrets/` on the host lives on `tmpfs` with mode `0400` and matches its consuming service user.

#### `NFR-SEC-002`: IAM Explicit Deny Against Bucket/Version Destruction and Least-Privilege SSM
- **Priority:** Must
- **References:** SDS §2.7
- **Description:** `EC2-VixygreyServer-Role` must:
  1. Include an explicit `Deny` policy statement for `s3:DeleteObjectVersion`, `s3:PutBucketVersioning`, `s3:PutLifecycleConfiguration`, `s3:PutBucketPolicy`, and `s3:DeleteBucket` across all three server-accessed primary buckets (`ente-photos`, `mail-blobs`, `ec2-backups`), hold read-only access to `${bucketPrefix}-nix-cache`, and hold **zero** access to `${bucketPrefix}-drive`, `${bucketPrefix}-drive-replica`, `${bucketPrefix}-archive`, or `${bucketPrefix}-ente-photos-replica`.
  2. Grant `ssm:GetParametersByPath` / `ssm:GetParameter(s)` on **both** `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/secrets` and `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/secrets/*` (for `yozakura secrets`), plus `ssm:GetParameter` on `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/deploy/system-path` (for `Selfhost-Switch`), isolating CI-writable deploy parameters from `/run/secrets`.
- **Acceptance Criteria:**
  - Attempting `aws s3api delete-object --bucket ${bucketPrefix}-ec2-backups --key <k> --version-id <v>` from the EC2 instance fails with an explicit deny error.
  - `aws ssm get-parameters-by-path --path /vixygrey-server/secrets --recursive --with-decryption` succeeds from the EC2 instance and excludes `/vixygrey-server/deploy/system-path`.

#### `NFR-SEC-003`: Native NixOS Service Policy (Zero OCI Containers by Default)
- **Priority:** Must
- **References:** SDS §4.1; ADR-0017, ADR-0018, ADR-0020, ADR-0021
- **Description:** All 9 host services run as native NixOS modules (`nixos-26.11`, with documented overlays in `nix/pkgs/` where upstream versions lag, e.g. Stalwart 1.x), requiring zero OCI containers. If any future service cannot run natively, it must run via `virtualisation.oci-containers` (Podman backend, never Docker) with exact-version + `@sha256:<digest>` pinning via Renovate (`ADR-0017`), ports bound strictly to `127.0.0.1`, `--memory=<budget>`, `--security-opt=no-new-privileges`, and `--cap-drop=ALL` (`ADR-0018` C4 `youki` remains N/A while zero OCI containers are deployed).
- **Acceptance Criteria:**
  - `ss -tulnp` confirms zero public container DNAT and that all internal HTTP backends bind strictly to `127.0.0.1`.
  - If an OCI container is ever introduced, `podman inspect` confirms exact `@sha256:` digest pins, loopback-only bindings, memory limits, `NoNewPrivileges`, and dropped capabilities.

#### `NFR-SEC-004`: Public Authentication Abuse Controls
- **Priority:** Must
- **References:** SDS §3.2, §4.6; ADR-0021
- **Description:** Public-facing mail authentication endpoints must enforce automated abuse throttling via Stalwart's built-in Auto-ban (blocking source IPs after repeated failed IMAP/SMTP/JMAP/WebUI sign-in attempts, with the reverse proxy forwarding verified TCP peer IPs via trusted proxy headers). Public TCP `22` is completely closed (`ADR-0021`), removing public SSH brute-force exposure entirely.
- **Acceptance Criteria:**
  - Stalwart Auto-ban configuration is active on the host.
  - External TCP `22` connections are dropped by the AWS Security Group and `nftables`.

#### `NFR-SEC-005`: Cryptographic Supply-Chain Pinning (`flake.lock` and Nix Hashes)
- **Priority:** Must
- **References:** SDS §3.1, §3.5; ADR-0018, ADR-0020
- **Description:** All host executables, packages, and overlays (`rustic`, `restic`, Stalwart, reverse proxy, and any custom packages in `nix/pkgs/`) must be pinned deterministically via `flake.lock` and Nix fixed-output SHA-256/SRI hashes (superseding `host/manifest/binaries.toml` per `ADR-0020`), built in CI, and signed before upload to `${bucketPrefix}-nix-cache`. Zero unverified `curl | sh` downloads may exist on the host.
- **Acceptance Criteria:**
  - `nix flake check` evaluates cleanly with pure flake evaluation (`--pure-eval`).
  - Nix refuses to realize any store path whose signature does not match `nix.settings.trusted-public-keys`.

#### `NFR-SEC-006`: Device S3 Identity Least Privilege and `rclone crypt` Key Custody
- **Priority:** Must
- **References:** SDS §2.11, §4.9; ADR-0004, ADR-0013, ADR-0019
- **Description:** Client devices must access S3 buckets with narrow, revocable credentials and strict offline key custody:
  1. **Desktop IAM Identity Center:** Provision two permission sets alongside `BedrockInvoke`: `DriveSync` (`s3:ListBucket`, `GetObject`, `PutObject`, `DeleteObject`, `AbortMultipartUpload`, `ListBucketMultipartUploads` on `${bucketPrefix}-drive` only; explicit `Deny` on `s3:DeleteObjectVersion`, `PutBucket*`, `PutLifecycleConfiguration`, `PutBucketVersioning`) and `ArchiveWrite` (`s3:ListBucket`, `ListBucketMultipartUploads`, `PutObject`, `GetObject`, `RestoreObject`, `AbortMultipartUpload` on `${bucketPrefix}-archive` only; explicit `Deny` on `s3:DeleteObject*`, `PutObjectRetention`, `BypassGovernanceRetention`, `PutBucket*`). `rclone` uses `env_auth = true` with the AWS SSO profile (verified on AWS SDK for Go v2; `aws configure export-credentials` documented as fallback).
  2. **Phone (Termux):** Prefer IAM Identity Center device-code login (`DriveSync` only). If interactive re-login proves unworkable on mobile, a dedicated IAM user `vixygrey-server-phone-drive` scoped solely to the `DriveSync` policy (zero archive or replica access) is permitted as a documented exception, with its key stored only in the phone's secret manager entry, rotated every 90 days, and revoked via the lost-device runbook.
  3. **Crypt & History Key Custody:** Separate passwords and salts for `drive-crypt` and `archive-crypt`, plus the client-side **Atuin** shell history encryption key (`ADR-0021`), must be stored in the Git-synced secret manager AND backed up in offline physical/hardware escrow alongside the `rustic`/`restic` repository password. None of these client keys may ever be written to AWS SSM Parameter Store or the EC2 host.
- **Acceptance Criteria:**
  - CDK / IAM policy assertions confirm `DriveSync` denies version deletion and bucket policy/lifecycle changes, `ArchiveWrite` denies all deletes and Object Lock bypasses, and neither grants access to replica buckets.
  - `docs/runbooks/crypt-key-escrow.md` and `docs/runbooks/lost-device.md` document key escrow, recovery, SSO session revocation, and `phone-drive` key revocation.

#### `NFR-SEC-007`: Native NixOS Systemd Sandboxing Exposure Threshold
- **Priority:** Must
- **References:** SDS §4.1; ADR-0020
- **Description:** Every native NixOS service module must enforce systemd hardening directives (`ProtectSystem=strict`, `PrivateTmp=true`, `NoNewPrivileges=true`, minimal `CapabilityBoundingSet`, `ReadWritePaths` scoped to `/srv/<service>`, and `DynamicUser` where persistent state allows). Each service unit must achieve a `systemd-analyze security <unit>` exposure score of `<= 4.0` (with any higher score explicitly documented and justified in its `nix/hosts/server/services/<service>.nix` file).
- **Acceptance Criteria:**
  - `systemd-analyze security` reports `<= 4.0` for every deployed service unit except explicitly documented exceptions.

#### `NFR-SEC-008`: Zero Secrets in `/nix/store` and Tmpfs Runtime Secret Delivery
- **Priority:** Must
- **References:** SDS §3.3; ADR-0020
- **Description:** Because `/nix/store` is world-readable, **no secret value may ever enter the Nix store, flake evaluation, or this public repository** (no `sops-nix` or `agenix` encrypted blobs in Git). `selfhost-secrets.service` (oneshot ordered before every secret-consuming unit) must fetch `/vixygrey-server/*` recursively from AWS SSM Parameter Store and write each secret to `/run/secrets/<name>` on **tmpfs** with mode `0400`, owned by the consuming service's pinned user. Services must reference secrets exclusively via `*File` options (`passwordFile`, etc.), systemd `LoadCredential=`, or `EnvironmentFile=` pointing into `/run/secrets`.
- **Acceptance Criteria:**
  - `mount` confirms `/run/secrets` resides on `tmpfs`; `stat` confirms every file under `/run/secrets` has mode `0400` and matches its consuming service user.
  - Searching `/nix/store` derivations for SSM secret values returns zero matches.
### 3.2 Privacy and Log Hygiene (`NFR-PRIV`)

#### `NFR-PRIV-001`: Log Minimization and Bounded Retention
- **Priority:** Must
- **References:** SDS §3.1, §4.3, §4.6
- **Description:** Because logs are the primary source of personal metadata on a self-hosted gateway, retention and collection must be strictly minimized:
  - `systemd-journald` must cap disk usage (`SystemMaxUse=256M`) and retention (`MaxRetentionSec=14d`).
  - Reverse proxy HTTP access logs must be disabled by default (or have client IPs truncated/redacted if temporarily enabled for debugging).
  - Stalwart logging must log to container stdout (`Console` without ANSI colors) at `info`/`warn` level without logging message bodies or PII payloads.
- **Acceptance Criteria:**
  - `/etc/systemd/journald.conf.d/10-vixygrey-server.conf` enforces `SystemMaxUse=256M` and `MaxRetentionSec=14d`.
  - Active reverse proxy configuration omits access log recording on public routes.
---

### 3.3 Resource Budget and Capacity (`NFR-RES`)

#### `NFR-RES-001`: ~1.3 GB Service Memory Budget, 30 GB Root GC, Swap, and `t4g.small` Sizing Gate
- **Priority:** Must
- **References:** SDS §3.1, §4.1; OVERVIEW §15.1; ADR-0018, ADR-0019, ADR-0020, ADR-0021
- **Description:** All 9 native NixOS services must fit within a **~1.3 GB** combined `MemoryMax=` budget (Proxy `64 MB`, Stalwart `384 MB`, `soft-serve` `64 MB`, `ntfy` `48 MB`, Blocky `160 MB`, Ente `museum` `192 MB`, PostgreSQL `256 MB`, Miniflux `64 MB`, Atuin `64 MB`), leaving > 2.2 GB for NixOS, page cache, and burst on the 4 GiB `t4g.medium`. NixOS must configure a 2 GiB swapfile (`/swapfile`, `vm.swappiness=10`), a 30 GB root EBS volume, automatic weekly `nix.gc` (`--delete-older-than 30d`), and `nix.settings.auto-optimise-store = true`. In Phase 5 (`T5.7`), measure memory usage over 7 days; if peak usage leaves at least `40%` headroom on `2 GB`, document the option to downsize to `t4g.small` in `ADR-0021` `## Outcome`, else stay on `t4g.medium`.
- **Acceptance Criteria:**
  - `free -m` on the running host shows 2 GiB of active swap and > 1,500 MB of available memory under steady-state load on `t4g.medium`.
  - `nix.gc` timer is enabled and root volume usage remains below `75%`.
  - 7-day sizing measurement is recorded in `ADR-0021` `## Outcome`.
---

### 3.4 Backup and Disaster Recovery (`NFR-BKP`)

#### `NFR-BKP-001`: Nightly Application-Consistent `rustic` Backup to S3 with Independent `restic` Verification
- **Priority:** Must
- **References:** SDS §5.1; ADR-0018, ADR-0019, ADR-0020, ADR-0021
- **Description:** Defined declaratively in `nix/hosts/server/backup.nix`, tool-neutral `backup.timer` (`OnCalendar=*-*-* 03:15:00 UTC`, `Persistent=true`) and `backup.service` must execute with `set -Eeuo pipefail`, a `systemd-inhibit --what=shutdown` lock preventing kernel-update reboots from interrupting pruning, and an `EXIT` trap guaranteeing safe cleanup. The backup job must:
  1. Never auto-run repository `init` (repository initialization is an explicit one-time deploy step).
  2. Create application-consistent dumps in `/srv/_dumps` (`sqlite3 .backup` for `soft-serve` and `ntfy`; `pg_dumpall | zstd` for shared PostgreSQL covering Ente, Miniflux, and Atuin; Stalwart 1.x online RocksDB checkpoint backup to `/srv/_dumps/stalwart` with zero mail downtime) and `fsync`.
  3. Run Nix-packaged `rustic` with `/etc/rustic/vixygrey-server.toml` (referencing `/run/secrets/restic-password` on tmpfs, `0400`) to back up `/srv` (including `/srv/soft-serve` repos and `/srv/_dumps`, excluding live DB files) to `${bucketPrefix}-ec2-backups` using IMDSv2 instance-profile credentials (zero static S3 keys). Host OS and service configs are reproducible from the Git flake and excluded from backup.
  4. Enforce retention via `rustic forget --prune` (`keep-daily = 7`, `keep-weekly = 4`, `keep-monthly = 6`).
  5. Keep Nix-packaged `restic` as an independent second implementation and execute `restic check --read-data-subset=5%` weekly against the repository written by `rustic`. A failure in either tool raises a high-priority alert.
  6. Publish CloudWatch custom metric `VixygreyServer/BackupSuccess = 1` and deliver low-priority success / high-priority failure alerts to ntfy loopback (`http://127.0.0.1:2586/alerts`).
- **Acceptance Criteria:**
  - A snapshot written by `rustic` is listed by `restic snapshots` and passes `restic check --read-data-subset=5%`.
  - Manual invocation of `backup.service` completes with exit code `0`, publishes `VixygreyServer/BackupSuccess`, and delivers the ntfy alert.
  - Simulating a mid-script failure leaves Stalwart running and delivers a high-priority failure alert to ntfy.
  - `EC2-VixygreyServer-Role` remains denied object-version purge (`NFR-SEC-002`).

#### `NFR-BKP-002`: RPO / RTO Targets and Mandatory Go-Live Bare-Metal Restore Drill
- **Priority:** Must
- **References:** SDS §5.1; OVERVIEW §10.1, §10.4; ADR-0018, ADR-0020
- **Description:** The system must achieve an RPO of <= 24 hours for EBS-resident data, an RPO of ~0 (with 30-day version rollback) for S3-resident data, and an RTO of <= 2 hours for a full bare-metal restore onto a fresh EC2 instance. Because the custom NixOS AMI contains the full system config, WireGuard keys persist in SSM, `/srv` UIDs/GIDs are pinned in `users.nix`, and the Elastic IP is retained by CDK, restoring onto a replacement instance requires zero client-side edits. `docs/runbooks/restore.md` must document restoration with both `rustic` and `restic`. A full restore drill onto a fresh instance is a mandatory Phase 5 go-live gate (`T5.6`), and quarterly drills thereafter alternate between `rustic` and `restic`.
- **Acceptance Criteria:**
  - Full restore drills using `rustic` and using `restic` both complete within 2 hours, and existing WireGuard peers, Git remotes, mail clients, and Ente apps reconnect without client-side edits.
---

### 3.5 Patching, Time Sync, Monitoring, and Cost Control (`NFR-OPS`)

#### `NFR-OPS-001`: Controlled Flake Updates and Kernel-Diff Reboots
- **Priority:** Must
- **References:** SDS §3.1, §4.1; ADR-0017, ADR-0020
- **Description:**
  - `system.autoUpgrade` stays disabled (`false`); Ubuntu `unattended-upgrades` and `podman-auto-update` no longer apply.
  - A scheduled weekly CI workflow opens a `flake.lock` update PR (and security advisories trigger an immediate lock-bump PR). Merging triggers `nix.yml` -> S3 binary cache -> `Selfhost-Switch`.
  - Any remaining `oci-containers` image digests update via Renovate PRs (`ADR-0017`).
  - Kernel updates schedule a reboot at `05:30 UTC` (outside the `03:15 UTC` backup and `04:00 UTC` DLM snapshot windows, reinforced by `systemd-inhibit`) only when `/run/booted-system/kernel` differs from `/run/current-system/kernel`.
- **Acceptance Criteria:**
  - `system.autoUpgrade.enable` is `false` in the evaluated NixOS config.
  - Scheduled weekly `flake.lock` update workflow is active in `.github/workflows/`.

#### `NFR-OPS-002`: Host and Application Monitoring & Alerting (`yozakura-*`)
- **Priority:** Must
- **References:** SDS §2.9, §5.2; ADR-0021
- **Description:**
  - `MonitoringConstruct` must create an SNS alert topic subscribed by `alertEmail` and CloudWatch alarms (prefixed `yozakura-`) for:
    1. `yozakura-status-check-system` (`StatusCheckFailed_System` -> EC2 `recover` action + SNS)
    2. `yozakura-status-check-instance` (`StatusCheckFailed_Instance` -> SNS)
    3. `yozakura-cpu-surplus-credits` (`CPUSurplusCreditsCharged` -> SNS)
    4. `yozakura-backup-heartbeat` (`VixygreyServer/BackupSuccess` missing data > 26 hours -> SNS)
    5. Route 53 public endpoint health-check alarms (`FR-OPS-002`: `mail.` HTTPS JMAP, `mail.:25` TCP, `ntfy.` HTTPS `/v1/health` -> SNS).
  - `MonitoringConstruct` must configure an Amazon Data Lifecycle Manager (DLM) policy snapshotting the `/srv` EBS data volume daily at `04:00 UTC` and retaining 7 snapshots.
  - Host systemd units must wire `OnFailure=notify-ntfy@%n.service` (posting via `yozakura` to `http://127.0.0.1:2586/alerts` with 🦇 tag), alongside host timers checking `/` and `/srv` disk usage (> 75% threshold) and wildcard + Stalwart TLS certificate expiration (< 14 days), feeding both immediate alerts and weekly `yozakura digest`.
- **Acceptance Criteria:**
  - All CloudWatch and Route 53 health-check alarms exist in `OK` state after initial deployment and backup completion.
  - Failing a monitored systemd unit triggers an alert message to ntfy `/alerts`.
#### `NFR-OPS-003`: Cost, Egress, and Bedrock/Marketplace AI Budgets
- **Priority:** Must
- **References:** SDS §2.10
- **Description:** `BudgetsConstruct` and the account billing setup must enforce three budgets alerting `alertEmail` (and SNS where supported):
  1. Monthly total cost budget (`80%` actual and `100%` forecasted spend against the ~$50/month baseline).
  2. Monthly data-transfer-out usage budget (`70 GB` and `90 GB` of the 100 GB/month free tier) using AWS `UsageTypeGroup` internet egress filters (covering region-prefixed EC2 and S3 egress types, not bare `DataTransfer-Out-Bytes`).
  3. **Bedrock & Marketplace AI Budget (Must):** Because third-party models such as Anthropic Claude on Bedrock are billed through AWS Marketplace, Bedrock cost control must NOT filter solely on `Service: Amazon Bedrock`. Provision both:
     - A CDK monthly cost budget covering AWS Marketplace + Amazon Bedrock billing (`BillingEntity: AWS Marketplace` and `Service: Amazon Bedrock`) alerting at `50%`, `80%`, and `100%`.
     - An AWS **AI Cost Budget** (`PublicOnDemandCost` metric for `Bedrock: Inference Model (Token)` across **All models**, which natively tracks third-party Marketplace foundation models within ~5 minutes and alerts via SNS, with SCP hard-blocking at 100% enabled if deployed in an AWS Organizations member account).
- **Acceptance Criteria:**
  - Synthesized CloudFormation template includes total cost, internet egress `UsageTypeGroup`, and Marketplace/Bedrock cost budgets.
  - Deploy runbook verifies the AI Cost Budget is active before desktop Bedrock usage begins.

#### `NFR-OPS-004`: Authoritative Time Synchronization
- **Priority:** Must
- **References:** SDS §3.1
- **Description:** The host must run `chrony` synchronized to the Amazon Time Sync Service (`169.254.169.123`, `prefer iburst minpoll 4 maxpoll 4`) to guarantee accurate clocks for TLS validation, ACME, DKIM/DMARC, WireGuard handshakes, and `rustic`/`restic` timestamps.
- **Acceptance Criteria:**
  - `chronyc tracking` reports synchronized state locked to `169.254.169.123` with offset < 5 ms.

---

## 4. Requirements Traceability Matrix

| Req ID | Summary | Design Section | ADR | Verification Method |
|---|---|---|---|---|
| `FR-INFRA-001` | Multi-stack CDK (`us-west-2` main + `us-east-2` replica + `us-east-1` health) | §2.1, §2.2 | ADR-0010, ADR-0012, ADR-0021 | `cdk synth` / `cdk deploy --all` |
| `FR-INFRA-002` | Single-AZ NAT-less IPv4 VPC + S3 Endpoint | §2.3 | ADR-0006 | CDK unit test + VPC route check |
| `FR-INFRA-003` | Retained EIP + 6-port Security Group (TCP `25,443,465,587,993` + UDP `51820`; no `22`/`80`) | §2.3 | ADR-0006, ADR-0021 | `scripts/verify.sh` (`nmap`) |
| `FR-INFRA-004` | `t4g.medium`, custom NixOS AMI, 30 GB root, IMDSv2 hop=1, `/srv` by label | §2.7, §3.1 | ADR-0005, ADR-0008, ADR-0020 | `amazon-init` off + IMDS + `/srv` label mount check |
| `FR-INFRA-006` | Staging config support + IAM Identity Center permission sets | §2.1, §2.11, §5.4 | ADR-0004, ADR-0019 | `cdk synth -c configFile=...` |
| `FR-HOST-001` | Flake-defined NixOS host (`nixos-26.11`), custom AMI, pinned UIDs/GIDs | §3.1 | ADR-0020 | `nix flake check`, `statix`, `deadnix`, AMI boot test |
| `FR-HOST-002` | CI ARM64 build, signed S3 binary cache, OIDC + `Selfhost-Switch` deploy | §2.12, §3.1 | ADR-0020 | Merge-to-`main` pull switch + signature rejection check |
| `FR-HOST-003` | Profile generation rollback (`configurationLimit = 10`) & kernel-diff reboot | §3.1, §5.3 | ADR-0020 | SSM rollback to generation `N-1` + kernel-diff check |
| `FR-STORAGE-001` | Three server-accessed primary S3 buckets (`bucketPrefix`) | §2.4 | ADR-0009, ADR-0019 | CDK unit test + `aws s3api` checks |
| `FR-STORAGE-002` | Conditional Ente desktop CORS only (web origins removed) | §2.4 | ADR-0021 | Desktop/mobile upload test + `ADR-0021` `## Outcome` |
| `FR-STORAGE-003` | Cross-region photo and drive replication to `us-east-2` | §2.4 | ADR-0012, ADR-0019 | Upload replication, delete-marker & `AccessDenied` tests |
| `FR-STORAGE-004` | Client-encrypted direct drive bucket (`-drive`, Intelligent-Tiering) | §2.4 | ADR-0019 | CDK lifecycle/CRR test + zero instance-role access check |
| `FR-STORAGE-005` | Cold archive bucket (`-archive`, Object Lock governance 1y, Deep Archive) | §2.4 | ADR-0019 | CDK Object Lock test + delete-denial check |
| `FR-NET-001` | WireGuard `10.8.0.0/24` + `.secrets/clients/` profiles (`yozakura`) | §3.3, §5.3 | ADR-0001, ADR-0021 | `wg show` + peer ping + un-masqueraded proxy check |
| `FR-NET-002` | Native NixOS `nftables` (6 public ports), `sshd` on `10.8.0.1:2222`, `soft-serve` on `10.8.0.1:22` | §3.2 | ADR-0016, ADR-0020, ADR-0021 | External `nmap` + `ss -tulnp` bind check |
| `FR-NET-003` | Tagged `serviceHostnames` (`public`: `mail`/`ntfy`; `vpn`: `git`/`rss`/`photos-api`/`atuin`) | §4.2 | ADR-0016, ADR-0019, ADR-0021 | `dig @10.8.0.1` vs `dig @1.1.1.1` (`NXDOMAIN` for VPN names) |
| `FR-NET-004` | Wildcard `*.<domain>` DNS-01 TLS (`:443` only, no `:80`), VPN-only routing & themed error pages | §4.3, App. A | ADR-0016, ADR-0018, ADR-0020, ADR-0021 | CT log check + Off-VPN `404` (incl. XFF) vs On-VPN `200` |
| `FR-SVC-001` | `soft-serve` VPN-only SSH (`:22`) & HTTPS Git, per-device users, CI-tested `pre-receive` hooks | §4.4 | ADR-0013, ADR-0015, ADR-0021 | Per-device access + force-push rejection + CI hook test |
| `FR-SVC-002` | Stalwart 1.x Mail + CalDAV VTODO tasks + Route 53 DNS-01 + S3 + SES | §2.8, §4.6 | ADR-0002, ADR-0009, ADR-0020, ADR-0021 | SPF/DKIM/DMARC + JMAP/DAV + VTODO sync |
| `FR-SVC-004` | Ente API-only (`services.ente` `museum`, VPN-only `photos-api.`) on shared PostgreSQL + S3 | §4.8 | ADR-0003, ADR-0012, ADR-0020, ADR-0021 | Mobile/desktop upload + CRR + off-VPN `404` |
| `FR-SVC-005` | `ntfy` 2.x (`services.ntfy-sh`) UnifiedPush + `alerts`, `digest`, and `agents` (write-only desktop token) | §4.5 | ADR-0020, ADR-0021 | Anonymous `/up*` + `/alerts` + `/agents` token check |
| `FR-SVC-006` | Miniflux (`services.miniflux`, VPN-only `rss.`) on shared PostgreSQL + native/Fever/GReader APIs + Dracula-Sakura CSS | §4.7 | ADR-0020, ADR-0021 | Native + Fever/GReader sync + CSS idempotency |
| `FR-SVC-008` | Desktop Bedrock via IAM Identity Center | §2.7, §2.11, §5.4 | ADR-0004 | `aws bedrock` call via desktop SSO |
| `FR-SVC-009` | Atuin (`services.atuin`, VPN-only `atuin.`) on shared PostgreSQL + `openRegistration = false` | §4.9 | ADR-0020, ADR-0021 | Shell history sync over VPN + registration closed |
| `FR-CLIENT-001` | Zero-knowledge `rclone crypt` desktop bisync, media mount, archive & Termux | §2.11, §4.11 | ADR-0013, ADR-0019 | Encrypted object inspection, bisync `--resync`, archive restore |
| `FR-OPS-001` | Unified `yozakura` Rust host binary (`secrets`, `digest`, `motd`) + CE/CW read-only IAM | §3.4, §5.2 | ADR-0018, ADR-0020, ADR-0021 | `cargo test`/`deny`/`audit` + `digest` ntfy + SSH MOTD |
| `FR-OPS-002` | `VixygreyServerHealthStack` (`us-east-1`): Route 53 checks (`mail./healthz/live`, TCP `25`, `ntfy./v1/health`) + SNS | §2.2, §2.9 | ADR-0021 | CDK Jest test + Route 53 `Healthy` check |
| `FR-THEME-001` | Dracula-Sakura theme from pinned `vixygrey-linux-setup` `palette.json` + host `yozakura` | §4.10 | ADR-0021 | Zero hard-coded hex audit + rendered surfaces check |
| `NFR-SEC-001` | Zero secrets/metadata in Git; SSM `/vixygrey-server/secrets/*` -> tmpfs `/run/secrets` (`0400`) | §2.5, §3.3, §5.3 | ADR-0020, ADR-0021 | CI `gitleaks` + `check-privacy.sh` + `stat` |
| `NFR-SEC-002` | Explicit S3 `Deny` + zero drive/archive access + scoped `/secrets` & `/deploy/system-path` SSM grants | §2.7 | ADR-0019, ADR-0020 | Version-delete denial + `get-parameters-by-path` |
| `NFR-SEC-003` | 100% native NixOS modules (zero OCI containers by default; loopback-only policy if ever added) | §4.1 | ADR-0017, ADR-0018, ADR-0020, ADR-0021 | `ss -tulnp` bind check |
| `NFR-SEC-004` | Stalwart Auto-ban + public TCP `22` closed | §3.2, §4.6 | ADR-0021 | Stalwart config check + external `nmap` |
| `NFR-SEC-005` | Supply-chain pinning via `flake.lock`, Nix hashes & signed binary cache | §3.1 | ADR-0018, ADR-0020 | `nix flake check` + unsigned path rejection |
| `NFR-SEC-006` | Device IAM Identity Center (`DriveSync`/`ArchiveWrite`), phone fallback, crypt + Atuin key escrow | §2.11, §4.11 | ADR-0013, ADR-0019, ADR-0021 | Policy deny tests + escrow/lost-device runbooks |
| `NFR-SEC-007` | Systemd sandboxing (`ProtectSystem=strict`, etc.; exposure `<= 4.0`) | §4.1 | ADR-0020 | `systemd-analyze security <unit>` |
| `NFR-SEC-008` | Zero secrets in `/nix/store`; tmpfs `/run/secrets` `0400` via `selfhost-secrets.service` (`yozakura secrets`) | §3.3 | ADR-0020, ADR-0021 | `mount` + `stat /run/secrets/*` + store audit |
| `NFR-PRIV-001` | Journald 14d/256M cap + reverse proxy access logs off | §3.1, §4.3 | ADR-0018, ADR-0020 | Journald config + proxy config validation |
| `NFR-RES-001` | ~1.3 GB across 9 native services + 30 GB root `nix.gc` + 2 GB swap + 7-day `t4g.small` sizing gate | §3.1, §4.1 | ADR-0018..0021 | `free -m` + `nix.gc` + `ADR-0021` `## Outcome` |
| `NFR-BKP-001` | Nightly online dumps (`soft-serve`, `ntfy`, `pg_dumpall` Ente+Miniflux+Atuin, Stalwart) + `rustic`/`restic` | §5.1 | ADR-0018..0021 | `backup.service` + `restic snapshots` + `restic check` |
| `NFR-BKP-002` | RPO 24h / RTO <= 2h + alternating `rustic`/`restic` restore drills (`T5.6`) | §5.1 | ADR-0018, ADR-0020 | Full bare-metal restore drill (both tools) |
| `NFR-OPS-001` | Weekly `flake.lock` PRs + `Selfhost-Switch` + kernel-diff `05:30 UTC` reboot | §3.1, §4.1 | ADR-0017, ADR-0020 | `system.autoUpgrade = false` + weekly lock workflow |
| `NFR-OPS-002` | `yozakura-*` CloudWatch & Route 53 health alarms, DLM snapshots, `OnFailure` ntfy alerts | §2.9, §5.2 | ADR-0018, ADR-0020, ADR-0021 | Alarm state + `OnFailure` trigger check |
| `NFR-OPS-003` | Total cost, `UsageTypeGroup` egress, and Marketplace/AI Bedrock budgets | §2.10 | — | CDK budget assertion + AI budget verification |
| `NFR-OPS-004` | Chrony (`services.chrony`) locked to Amazon Time Sync `169.254.169.123` | §3.1 | ADR-0020 | `chronyc tracking` verification |

---

## 5. Retired Requirement IDs

Requirement IDs retired by later ADRs are preserved here so historical task references remain auditable and CI can validate that every cited `(N)FR-*` ID is defined:

| Retired ID | Former Scope | Superseded / Removed By |
|---|---|---|
| `FR-INFRA-005` | Immutable S3 config-bundle asset & constant Ubuntu UserData bootstrap loader | `ADR-0020` (replaced by `FR-HOST-001`..`FR-HOST-003` NixOS flake + `Selfhost-Switch`) |
| `FR-SVC-003` | SFTPGo cloud file server on `<bucket-prefix>-cloud-drive` (`files.<domain>`) | `ADR-0019` (replaced by `FR-STORAGE-004` + `FR-CLIENT-001` direct-to-S3 `rclone crypt`) |
| `FR-SVC-007` | Syncthing 2.x peer-to-peer VPN sync daemon | `ADR-0019` (replaced by `FR-CLIENT-001` desktop `rclone bisync`) |
