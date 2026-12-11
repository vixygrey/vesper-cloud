# System Requirements Specification (SRS)

- **Project:** `vixygrey-server`
- **Status:** Baseline (Rev 3 + Design Review Remediation + ADR-0018 Rust Tooling + ADR-0019 `rclone crypt` + ADR-0020 NixOS Host)
- **Target Region:** `us-west-2` (primary), `us-east-2` (photo and drive replicas)
- **Precedence:** Normative for acceptance criteria (see [`AGENTS.md`](../AGENTS.md) §5)
- **References:** [`specs/design.md`](./design.md), [`specs/adr/README.md`](./adr/README.md), [`OVERVIEW.md`](../OVERVIEW.md)

---

## 1. Purpose, Scope, and Conventions

### 1.1 System Purpose

`vixygrey-server` replaces commercial cloud services (mail, calendar, contacts, encrypted cloud drive and cold archives, photo backup, Git hosting, password/secret sync, push notifications, RSS, bookmarks, private DNS, and VPN egress) with modular, open-source services running on a single hardened AWS Graviton (`t4g.medium`) instance. AWS resources are provisioned declaratively with AWS CDK (TypeScript), and the host runs **NixOS** configured by a flake in this repository (`ADR-0020`), using native NixOS service modules wherever available and loopback-only OCI containers (Podman backend) for any remaining workloads.

### 1.2 Target Client Environment

- **Desktop (Linux / macOS):** Terminal-first environment connecting over split-tunnel WireGuard (with an on-demand full-tunnel profile) and standard protocols (JMAP/IMAP/SMTP, CalDAV/CardDAV, Git over SSH, Google Reader API, ntfy HTTP/WebSocket), plus direct AWS HTTPS calls for Amazon Bedrock and client-encrypted S3 storage (`rclone crypt`) via AWS IAM Identity Center.
- **Mobile (de-Googled Android / CalyxOS or GrapheneOS):** Connects via the WireGuard app, uses ntfy as its UnifiedPush distributor, syncs end-to-end encrypted photos with Ente Photos, and accesses the Git-synced secret manager and on-demand `rclone crypt` drive storage through Termux.

### 1.3 Non-Goals (v1)

1. Multi-AZ high availability or automatic failover beyond EC2 instance auto-recovery and backup restoration.
2. Collaborative real-time office document editing (Google Docs/Sheets equivalent).
3. CI/CD job runners on the 4 GiB host (Forgejo Actions are deferred to an external runner).
4. Anonymity-grade VPN routing (the VPN provides trusted egress and DNS filtering, not anonymity).
5. Multi-tenant public signups or enterprise SSO/OIDC identity management.
6. Regulated data processing (HIPAA/PHI, PCI-DSS).
7. Third-party file sharing and browser-based file management (personal files and cold archives are stored directly in S3 using client-side `rclone crypt` encryption per `ADR-0019`).

### 1.4 Requirement Conventions

Each requirement carries a stable identifier (`FR-*` for functional requirements, `NFR-*` for non-functional, security, privacy, and operational requirements), priority (`Must`, `Should`), linked ADRs/Design sections, and explicit verification criteria.

---

## 2. Functional Requirements

### 2.1 AWS Infrastructure and Provisioning (`FR-INFRA`)

#### `FR-INFRA-001`: Declarative Multi-Stack CDK Application
- **Priority:** Must
- **References:** SDS §2.1, §2.2; ADR-0010, ADR-0012
- **Description:** The AWS infrastructure must be defined in a TypeScript AWS CDK v2 application (`cdk/`) reading typed configuration from `cdk/config.json` (or an alternate file via `--context configFile=...`, such as `cdk/config.staging.json`). Configuration fields include `accountId`, `domainName`, `bucketPrefix`, `awsRegion`, `sesRegion`, `replicaRegion`, `alertEmail`, `serviceHostnames`, `vpnPeers`, `bedrockRegions`, `monthlyCostBudgetUsd`, and `monthlyBedrockBudgetUsd`. It must synthesize two stacks:
  1. `VixygreyServerStack` deployed to `us-west-2`.
  2. `VixygreyServerReplicaStack` deployed to `us-east-2` owning the cross-region photo replica bucket.
- **Acceptance Criteria:**
  - `npx cdk synth` succeeds without warnings or unresolved environment tokens.
  - `npx cdk deploy --all` provisions both stacks idempotently from a bootstrapped AWS account.

#### `FR-INFRA-002`: Single-AZ NAT-less IPv4 VPC with S3 Gateway Endpoint
- **Priority:** Must
- **References:** SDS §2.3; ADR-0006
- **Description:** `NetworkingConstruct` must create a dedicated `/24` IPv4 VPC with `maxAzs: 1`, one public subnet, `natGateways: 0`, and no IPv6 CIDR blocks or AAAA records. An S3 Gateway VPC Endpoint must be attached to the public subnet route table so all S3 traffic stays on the AWS network at zero data-transfer cost.
- **Acceptance Criteria:**
  - VPC contains zero NAT gateways and one S3 Gateway Endpoint entry in the public route table.
  - No IPv6 CIDR or IPv6 security group rules exist in the synthesized CloudFormation template.

#### `FR-INFRA-003`: Retained Elastic IP and Public Security Group Allowlist
- **Priority:** Must
- **References:** SDS §2.3; ADR-0006, ADR-0007
- **Description:** `NetworkingConstruct` must allocate an Elastic IP (`CfnEIP` + `CfnEIPAssociation`) with `RemovalPolicy.RETAIN`. The instance security group must allow inbound IPv4 traffic only on 8 ports:
  - TCP `22` (`0.0.0.0/0`, Forgejo Git SSH)
  - TCP `25` (`0.0.0.0/0`, Stalwart inbound SMTP)
  - TCP `80`, `443` (`0.0.0.0/0`, Caddy HTTP/HTTPS, TCP only; no UDP `443`)
  - TCP `465`, `587` (`0.0.0.0/0`, Stalwart SMTP submission)
  - TCP `993` (`0.0.0.0/0`, Stalwart IMAPS)
  - UDP `51820` (`0.0.0.0/0`, WireGuard)
- **Acceptance Criteria:**
  - External `nmap -Pn -p- <EIP>` and UDP scan on `51820` show only those 8 ports open/reachable; all other ports are filtered.
  - Replacing the EC2 instance preserves the Elastic IP address.

#### `FR-INFRA-004`: Graviton Compute Instance, Custom NixOS AMI, IMDSv2 Hop Limit, and `/srv` Volume
- **Priority:** Must
- **References:** SDS §2.7, §3.1; ADR-0005, ADR-0008, ADR-0020
- **Description:** `ComputeConstruct` must launch a `t4g.medium` (2 vCPU, 4 GiB RAM, ARM64) instance using the private flake-built NixOS ARM64 AMI ID recorded in `cdk/config.json` (placeholder `ami-0123456789abcdef0` in examples; never relying on public NixOS AMIs that expire after 90 days). The launch template must enforce:
  - `requireImdsv2: true`
  - `httpPutResponseHopLimit: 2` (for any loopback-only OCI containers needing IMDSv2 credentials)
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

#### `FR-STORAGE-002`: Ente Photos Bucket CORS Policy
- **Priority:** Must
- **References:** SDS §2.4
- **Description:** `${bucketPrefix}-ente-photos` must configure CORS allowing `GET`, `PUT`, `POST`, `DELETE`, and `HEAD` from origins `https://photos.<domain>` and `https://albums.<domain>`, exposing the `ETag` response header.
- **Acceptance Criteria:**
  - Browser preflight (`OPTIONS`) requests from `https://photos.<domain>` and `https://albums.<domain>` receive matching `Access-Control-Allow-*` and `Access-Control-Expose-Headers: ETag` headers.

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
- **References:** SDS §3.2; ADR-0007, ADR-0016, ADR-0020
- **Description:** NixOS `networking.nftables` must declaratively own the entire host ruleset with default `drop` on `input` and `forward` (no Podman/netavark `flush ruleset` conflicts and no public container DNAT, because any remaining OCI containers bind strictly to `127.0.0.1` behind the native reverse proxy):
  - `input`: accept `established,related`, `iif lo`, `iif wg0 ip saddr 10.8.0.0/24` (host `sshd`, Blocky DNS, reverse proxy VPN listener), public TCP `22` (Git SSH, rate-limited `15/minute` burst `30`), `25`, `80`, `443`, `465`, `587`, `993`, public UDP `51820` (WireGuard), and rate-limited essential ICMP. Everything else dropped.
  - `forward`: accept `established,related` and VPN egress (`iif wg0 oif "${uplinkInterface}"`) only.
  - `postrouting`: masquerade `ip saddr 10.8.0.0/24` strictly on the uplink interface (`oifname "${uplinkInterface}"`), never on `wg0` or loopback.
  - Host `sshd` (`services.openssh`) must bind strictly to `10.8.0.1:22` ordered after `wg0`. The Git service SSH server must bind the instance's private IP on port `22` (or integrate via `AuthorizedKeysCommand` on a single `sshd` if unable to bind a specific address). Blocky (`:53`) must bind strictly to `10.8.0.1`.
- **Acceptance Criteria:**
  - External connections to `22`, `25`, `80`, `443`, `465`, `587`, `993`, and UDP `51820` succeed; all other ports are dropped.
  - Connecting to `<EIP>:22` reaches the Git SSH server; connecting to `10.8.0.1:22` over WireGuard reaches host `sshd`.
  - VPN traffic hitting `10.8.0.1:443` arrives at the reverse proxy with its `10.8.0.x` source address intact.
  - `ss -tulnp` confirms `sshd` and Blocky bind exclusively to `10.8.0.1` and any OCI containers bind exclusively to `127.0.0.1`.

#### `FR-NET-003`: Split-Horizon DNS and Ad/Tracker Filtering via Blocky
- **Priority:** Must
- **References:** SDS §4.2; ADR-0016, ADR-0019
- **Description:** Blocky must run on `10.8.0.1:53` (TCP/UDP) ordered after `wg-quick@wg0.service`, reading its rendered config from `/etc/vixygrey-server/config/blocky/config.yml`. Its `customDNS` mapping must be generated from the same canonical `serviceHostnames` array used by Route 53 (`mail`, `git`, `photos`, `photos-api`, `albums`, `ntfy`, `rss`, `links`, `autoconfig`) so every hosted service domain resolves to `10.8.0.1` for VPN peers. Upstream resolvers must use DNS-over-HTTPS (Quad9 primary, Cloudflare secondary) with ad/tracker blocklists enabled.
- **Acceptance Criteria:**
  - Every hostname in `serviceHostnames` resolves to `10.8.0.1` via `dig @10.8.0.1` and to `<EIP>` via `dig @1.1.1.1`.
  - Known ad/tracking domains queried against `10.8.0.1` return `0.0.0.0` or `NXDOMAIN`.

#### `FR-NET-004`: Reverse Proxy TLS Termination and VPN-Gated Admin Routing
- **Priority:** Must
- **References:** SDS §4.3, Appendix A; ADR-0016, ADR-0018, ADR-0019
- **Description:** The reverse proxy (Caddy active after Ferron `2.8.1` failed Criterion 8 in `ADR-0018`, with Ferron tracked as deferred candidate in SDS Appendix A) must terminate TLS on `:80/tcp` and `:443/tcp` (TCP only; no UDP `443` unless Security Group, nftables, and `FR-INFRA-003` are updated together) for all web hostnames using automated ACME HTTP-01 certificates persisted under `/srv`. Client IP matching must derive strictly from the TCP peer (spoofed external `X-Forwarded-For` headers must never satisfy the VPN allowlist), while forwarding accurate client IP headers to upstreams. Routing rules must enforce VPN-only (`10.8.0.0/24`) access for all admin interfaces and sensitive paths, returning HTTP `404` to non-VPN clients:
  - `git.<domain>`: block `/admin*` and `/-/admin*` off-VPN; proxy public repo/web paths to `forgejo:3000`.
  - `mail.<domain>`: allowlist only `/.well-known/*`, `/jmap*`, `/dav/*`, and `/auth/*` off-VPN (plus `301` redirects from `/.well-known/caldav` and `/.well-known/carddav` to Stalwart DAV paths); restrict Stalwart web admin (`/admin*`, `/`) to `10.8.0.0/24`.
  - `links.<domain>`: block `/admin*` (Django admin) off-VPN.
  - `rss.<domain>`, `ntfy.<domain>` (including long-lived WebSocket/SSE streams >= 1 hour), `autoconfig.<domain>`, `photos.<domain>`, `albums.<domain>`, `photos-api.<domain>` (streaming uploads/downloads without whole-body buffering): proxy to respective internal containers on `selfhosted.network`.
  The active reverse proxy configuration must be validated non-interactively in CI with a command that exits non-zero on error.
- **Acceptance Criteria:**
  - Off-VPN requests (including requests with spoofed `X-Forwarded-For: 10.8.0.3`) to `https://git.<domain>/-/admin`, `https://mail.<domain>/admin`, and `https://links.<domain>/admin/` return HTTP `404`.
  - On-VPN requests (sourced from `10.8.0.x` via split-horizon DNS and un-masqueraded `wg0` routing) to those same URLs return HTTP `200` or the application login redirect (`302`/`303`).
  - CI validates the rendered proxy config cleanly and fails on syntax errors.
---

### 2.4 Application Services (`FR-SVC`)

#### `FR-SVC-001`: Forgejo Rootless LTS and Git-Synced Secret Manager Remote
- **Priority:** Must
- **References:** SDS §4.4; ADR-0007, ADR-0013, ADR-0014, ADR-0015
- **Description:** Forgejo must run the rootless LTS image (`codeberg.org/forgejo/forgejo:15.0.12-rootless@sha256:...`) as UID 1000 with zero `AddCapability` grants, SQLite storage under `/srv/forgejo`, `DISABLE_REGISTRATION=true`, `REQUIRE_SIGNIN_VIEW=true`, and built-in Go SSH on internal port `2222` published via rendered Quadlet drop-in on `<private-eni-ip>:22:2222/tcp` (advertising `SSH_PORT=22`). Outbound notifications relay via `stalwart:587`. For the private ciphertext repository of the user's Git-synced secret manager:
  - Each client device (desktops, Termux on mobile) authenticates with a **dedicated per-device write-enabled deploy key** scoped strictly to the secrets repository (not an account-wide user SSH key), using a per-repo `~/.ssh/config` `Host` alias.
  - Branch protection on the secrets repository's default branch must block force-pushes and branch deletion for **all** pushers, explicitly including deploy keys.
- **Acceptance Criteria:**
  - Anonymous visitors to `https://git.<domain>` cannot register accounts or browse private repositories.
  - `git clone` / `git push` over SSH on port 22 succeeds using a device's scoped deploy key both on-VPN and off-VPN, while that same key is rejected on any other repository.
  - `git push --force` to the protected default branch of the secrets repository is rejected even when using a write deploy key.

#### `FR-SVC-002`: Stalwart 1.x Mail, Calendar, Contacts, and Amazon SES Relay
- **Priority:** Must
- **References:** SDS §2.8, §4.6; ADR-0002, ADR-0009
- **Description:** Stalwart must run the 1.x stable stream (`docker.io/stalwartlabs/stalwart:v1.2.4@sha256:...` with `Init=true`, volumes `/etc/stalwart` and `/var/lib/stalwart`) serving SMTP (`:25`), Submission (`:465`, `:587`), IMAPS (`:993`), JMAP, CalDAV, and CardDAV (`:8080` behind Caddy):
  - **Declarative Configuration:** `/etc/stalwart/config.json` defines the RocksDB data store (`/var/lib/stalwart`), while all runtime objects (`Domain`, `SystemSettings`, `BlobStore`, `DnsServer`, `AcmeProvider`, `MtaRoute`, `DataRetention`, `Account` app relay users, and `Auto-ban`) are applied idempotently via `stalwart-cli apply --file plan.ndjson`.
  - **Certificates:** Stalwart obtains TLS certificates for `mail.<domain>` via ACME DNS-01 against Route 53 with IAM permissions restricted to `_acme-challenge.*` `TXT` records.
  - **Storage:** Message bodies and blobs are stored in S3 (`${bucketPrefix}-mail-blobs`, `verifyAfterWrite: false` for AWS S3), while metadata/config/indexes remain in RocksDB under `/srv/stalwart/data`.
  - **Outbound Relay & DNS:** Outbound mail relays through Amazon SES (`email-smtp.us-west-2.amazonaws.com:587` with STARTTLS) signed by SES Easy DKIM (without double-signing in Stalwart). `DnsMailConstruct` provisions MX (`10 mail.<domain>`), apex SPF (`v=spf1 include:amazonses.com -all`), `_dmarc` TXT, SES Easy DKIM CNAMEs, `bounce.<domain>` MAIL FROM records, and SRV records (`_caldavs._tcp`, `_carddavs._tcp`, `_imaps._tcp`, `_submissions._tcp`).
  - **Internal App Relay:** Declaratively provisioned Stalwart accounts (`forgejo@`, `ente@`) authenticate to `stalwart:587` over `selfhosted.network` using credentials rendered from SSM.
- **Acceptance Criteria:**
  - Outbound test email to an external recipient passes SPF, DKIM, and DMARC alignment checks.
  - Inbound email from an external provider is stored in `${bucketPrefix}-mail-blobs` and readable over JMAP and IMAPS (`:993`).
  - CalDAV and CardDAV clients discover endpoints via `/.well-known/` or SRV records and sync events/contacts.

#### `FR-SVC-004`: Ente End-to-End Encrypted Photos on S3
- **Priority:** Must
- **References:** SDS §4.8; ADR-0003, ADR-0012
- **Description:** Ente must run as three containers on `selfhosted.network` using Ente's current GHCR organization (`ghcr.io/ente/*`, never deprecated `ghcr.io/ente-io/*`):
  1. `docker.io/library/postgres:16.15-alpine@sha256:...` storing metadata in `/srv/ente/postgres`.
  2. `ghcr.io/ente/server:<pinned-tag>@sha256:...` serving `photos-api.<domain>`.
  3. `ghcr.io/ente/web:<pinned-tag>@sha256:...` configured with runtime environment variable `ENTE_API_ORIGIN=https://photos-api.<domain>` serving `photos.<domain>` (`:3000`) and `albums.<domain>` (`:3002`).
  `museum.yaml` must reference secrets rendered from SSM (`key.encryption`, `key.hash`, `jwt.secret`, Postgres password, SMTP credentials) and target `${bucketPrefix}-ente-photos`. S3 authentication must first be tested with the EC2 instance profile (ADR-0003), falling back to a scoped IAM user (`ente-s3`) if `museum` requires static credentials, with the empirical result appended as a dated `Outcome` addendum to ADR-0003.
- **Acceptance Criteria:**
  - Desktop web and mobile Ente Photos app authenticate against `https://photos-api.<domain>` and upload encrypted photos to `${bucketPrefix}-ente-photos` (which replicate to `${bucketPrefix}-ente-photos-replica` in `us-east-2`).
  - Publicly shared album links open on `https://albums.<domain>`.

#### `FR-SVC-005`: ntfy Push Notification Server and UnifiedPush Distributor
- **Priority:** Must
- **References:** SDS §4.5
- **Description:** ntfy (`docker.io/binwiederhier/ntfy:v2.38.4@sha256:...`) must serve `ntfy.<domain>` via Caddy and also bind a loopback-only host port `127.0.0.1:2586:80/tcp` for reliable host script/systemd alerting. State lives in SQLite under `/srv/ntfy`. Access control must be provisioned declaratively via rendered configuration (`auth-default-access: deny-all`, `auth-users`, `auth-access` with `*:up*:write-only` for anonymous UnifiedPush and `server:alerts:wo` for host alerts, and `auth-tokens` loading the SSM `server` token).
- **Acceptance Criteria:**
  - Unauthenticated reads or writes to arbitrary topics are rejected (`HTTP 401`/`403`).
  - Unauthenticated `POST` to `/up1234567890` succeeds for UnifiedPush delivery.
  - Authenticated `POST` to `http://127.0.0.1:2586/alerts` using the SSM `server` token delivers a push notification to subscribed clients.

#### `FR-SVC-006`: FreshRSS and Linkding
- **Priority:** Must
- **References:** SDS §4.7
- **Description:**
  - FreshRSS (`docker.io/freshrss/freshrss:1.31.0@sha256:...`) must serve `rss.<domain>` with SQLite storage under `/srv/freshrss` and the Google Reader API enabled.
  - Linkding (`docker.io/sissbruecker/linkding:1.47.0@sha256:...`) must serve `links.<domain>` with SQLite storage under `/srv/linkding`, superuser provisioned from SSM, and `/admin*` gated to VPN peers via Caddy.
- **Acceptance Criteria:**
  - An RSS reader client authenticates against `https://rss.<domain>/api/greader.php` and syncs feeds.
  - Bookmarks saved in `https://links.<domain>` persist in `/srv/linkding` SQLite database.

#### `FR-SVC-008`: Desktop Amazon Bedrock Integration
- **Priority:** Must
- **References:** SDS §2.7, §5.4; ADR-0004
- **Description:** AI coding harnesses on the desktop must authenticate directly to Amazon Bedrock using short-lived AWS IAM Identity Center credentials (`aws sso login --profile bedrock`). The `BedrockInvoke` permission set must grant `bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream`, `bedrock:Converse`, and `bedrock:ConverseStream` on target cross-region inference-profile ARNs and underlying foundation-model ARNs in `bedrockRegions`. The EC2 instance role (`EC2-VixygreyServer-Role`) must have zero Bedrock permissions.
- **Acceptance Criteria:**
  - Desktop CLI invokes configured Bedrock inference profiles using the SSO profile.
  - `EC2-VixygreyServer-Role` IAM policy contains no `bedrock:*` statements.

---

### 2.5 Client-Side Encrypted Storage and Archive (`FR-CLIENT`)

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
- **References:** AGENTS.md §2; SDS §2.5, §5.3
- **Description:** No secret, private key, password, token, real domain name, real AWS account ID, Elastic IP, or hosted zone ID may appear in CDK source code, `host/` templates, client examples, commits, or PR descriptions. All secrets must be seeded once into AWS SSM Parameter Store as `SecureString` parameters under `/vixygrey-server/*` via `scripts/seed-secrets.sh` (without printing secrets to terminal scrollback), and rendered at boot by `bootstrap.sh` into `/etc/vixygrey-server/secrets/` with permissions `0600` (`root:root`). All local generated key material and rendered WireGuard client profiles must live exclusively under `.secrets/` (gitignored).
- **Acceptance Criteria:**
  - CI `gitleaks` and `scripts/check-privacy.sh` pass with zero findings on every commit and PR.
  - Every file under `/etc/vixygrey-server/secrets/` on the host has mode `0600` and owner `root:root`.

#### `NFR-SEC-002`: IAM Explicit Deny Against Bucket/Version Destruction and Least-Privilege SSM
- **Priority:** Must
- **References:** SDS §2.7
- **Description:** `EC2-VixygreyServer-Role` must:
  1. Include an explicit `Deny` policy statement for `s3:DeleteObjectVersion`, `s3:PutBucketVersioning`, `s3:PutLifecycleConfiguration`, `s3:PutBucketPolicy`, and `s3:DeleteBucket` across all three server-accessed primary buckets (`ente-photos`, `mail-blobs`, `ec2-backups`), hold read-only access to `${bucketPrefix}-nix-cache`, and hold **zero** access to `${bucketPrefix}-drive`, `${bucketPrefix}-drive-replica`, `${bucketPrefix}-archive`, or `${bucketPrefix}-ente-photos-replica`.
  2. Grant `ssm:GetParametersByPath` / `ssm:GetParameter(s)` on **both** `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server` and `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/*` (required by AWS IAM for `--path /vixygrey-server`).
- **Acceptance Criteria:**
  - Attempting `aws s3api delete-object --bucket ${bucketPrefix}-ec2-backups --key <k> --version-id <v>` from the EC2 instance fails with an explicit deny error.
  - `aws ssm get-parameters-by-path --path /vixygrey-server --recursive --with-decryption` succeeds from the EC2 instance.

#### `NFR-SEC-003`: Native NixOS Service Preference and Loopback-Only OCI Container Policy
- **Priority:** Must
- **References:** SDS §4.1; ADR-0017, ADR-0018, ADR-0020
- **Description:** Services must run as native NixOS modules (`nixos-26.11`, with documented overlays in `nix/pkgs/` where upstream versions lag) wherever `nixpkgs` provides them. Any service that cannot run natively must run via `virtualisation.oci-containers` (Podman backend, never Docker) with:
  - Fully-qualified exact-version + `@sha256:<digest>` pinned image references updated via Renovate PRs (`ADR-0017`)
  - Ports published **exclusively on `127.0.0.1`** (or Unix socket) behind the native reverse proxy, avoiding netavark public DNAT
  - `--memory=<budget>`, `--security-opt=no-new-privileges`, and `--cap-drop=ALL`
  - Optional later evaluation of `youki` (`ADR-0018` C4) narrowed strictly to any remaining OCI containers.
- **Acceptance Criteria:**
  - `ss -tulnp` confirms zero OCI containers bind `0.0.0.0` or public interfaces.
  - `podman inspect` (if any OCI containers are active) confirms exact `@sha256:` digest pins, memory limits, `NoNewPrivileges`, and dropped capabilities.

#### `NFR-SEC-004`: Authentication Abuse and Rate-Limiting Controls
- **Priority:** Must
- **References:** SDS §3.2, §4.6
- **Description:** Public-facing authentication endpoints must enforce automated abuse throttling:
  - Stalwart's built-in Auto-ban must be enabled to block source IPs after repeated failed IMAP/SMTP/JMAP/WebUI sign-in attempts (with Caddy forwarding client IPs via trusted proxy headers).
  - Host `nftables` must enforce a new-connection rate limit (`15/minute`, burst `30`) on public TCP port `22` (Git SSH).
- **Acceptance Criteria:**
  - Stalwart Auto-ban configuration is active on the host.
  - Bursting new TCP connections to `<EIP>:22` beyond the limit triggers `nftables` rate limiting.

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
  1. **Desktop IAM Identity Center:** Provision two permission sets alongside `BedrockInvoke`: `DriveSync` (`s3:ListBucket`, `GetObject`, `PutObject`, `DeleteObject`, `AbortMultipartUpload`, `ListBucketMultipartUploads` on `${bucketPrefix}-drive` only; explicit `Deny` on `s3:DeleteObjectVersion`, `PutBucket*`, `PutLifecycleConfiguration`, `PutBucketVersioning`) and `ArchiveWrite` (`s3:ListBucket`, `PutObject`, `GetObject`, `RestoreObject`, `AbortMultipartUpload` on `${bucketPrefix}-archive` only; explicit `Deny` on `s3:DeleteObject*`, `PutObjectRetention`, `BypassGovernanceRetention`, `PutBucket*`). `rclone` uses `env_auth = true` with the AWS SSO profile (verified on AWS SDK for Go v2; `aws configure export-credentials` documented as fallback).
  2. **Phone (Termux):** Prefer IAM Identity Center device-code login (`DriveSync` only). If interactive re-login proves unworkable on mobile, a dedicated IAM user `vixygrey-server-phone-drive` scoped solely to the `DriveSync` policy (zero archive or replica access) is permitted as a documented exception, with its key stored only in the phone's secret manager entry, rotated every 90 days, and revoked via the lost-device runbook.
  3. **Crypt Key Custody:** Separate passwords and salts for `drive-crypt` and `archive-crypt` must be stored in the Git-synced secret manager AND backed up in offline physical/hardware escrow alongside the `rustic`/`restic` repository password. Neither key pair may ever be written to AWS SSM Parameter Store or the EC2 host.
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

#### `NFR-RES-001`: 4 GiB Memory Footprint, 30 GB Root GC, and Swap Safety Net
- **Priority:** Must
- **References:** SDS §3.1, §4.1; OVERVIEW §15.1; ADR-0018, ADR-0019, ADR-0020
- **Description:** Running native NixOS services (rather than 10 container runtimes) reduces steady-state memory overhead further beneath the ~2.0 GiB ceiling (`MemoryMax=` systemd limits applied per service unit), leaving > 1.6 GiB for OS, page cache, and burst on the 4 GiB `t4g.medium`. NixOS must configure a 2 GiB swapfile (`/swapfile`, `vm.swappiness=10`), a 30 GB root EBS volume, automatic weekly `nix.gc` (`--delete-older-than 30d`), and `nix.settings.auto-optimise-store = true`.
- **Acceptance Criteria:**
  - `free -m` on the running host shows 2 GiB of active swap and at least 1,000 MB of available memory under steady-state load.
  - `nix.gc` timer is enabled and root volume usage remains below `75%`.
---

### 3.4 Backup and Disaster Recovery (`NFR-BKP`)

#### `NFR-BKP-001`: Nightly Application-Consistent `rustic` Backup to S3 with Independent `restic` Verification
- **Priority:** Must
- **References:** SDS §5.1; ADR-0018, ADR-0019, ADR-0020
- **Description:** Defined declaratively in `nix/hosts/server/backup.nix`, tool-neutral `backup.timer` (`OnCalendar=*-*-* 03:15:00 UTC`, `Persistent=true`) and `backup.service` must execute with `set -Eeuo pipefail`, a `systemd-inhibit --what=shutdown` lock preventing kernel-update reboots from interrupting pruning, and an `EXIT` trap guaranteeing safe cleanup. The backup job must:
  1. Never auto-run repository `init` (repository initialization is an explicit one-time deploy step).
  2. Create application-consistent dumps in `/srv/_dumps` (`sqlite3 .backup` for SQLite-backed services; `pg_dumpall | zstd` for PostgreSQL; Stalwart 1.x online RocksDB checkpoint backup to `/srv/_dumps/stalwart` with zero mail downtime) and `fsync`.
  3. Run Nix-packaged `rustic` with `/etc/rustic/vixygrey-server.toml` (referencing `/run/secrets/restic-password` on tmpfs, `0400`) to back up `/srv` (excluding live DB files) to `${bucketPrefix}-ec2-backups` using IMDSv2 instance-profile credentials (zero static S3 keys). Host OS and service configs are reproducible from the Git flake and excluded from backup.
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

#### `NFR-OPS-002`: Host and Application Monitoring & Alerting
- **Priority:** Must
- **References:** SDS §2.9, §5.2
- **Description:**
  - `MonitoringConstruct` must create an SNS alert topic subscribed by `alertEmail` and CloudWatch alarms for:
    1. `StatusCheckFailed_System` (triggers EC2 `recover` action + SNS)
    2. `StatusCheckFailed_Instance` (triggers SNS)
    3. `CPUSurplusCreditsCharged` (triggers SNS)
    4. `VixygreyServer/BackupSuccess` missing data for > 26 hours (triggers SNS)
  - `MonitoringConstruct` must configure an Amazon Data Lifecycle Manager (DLM) policy snapshotting the `/srv` EBS data volume daily at `04:00 UTC` and retaining 7 snapshots.
  - Host systemd units must wire `OnFailure=notify-ntfy@%n.service` (posting via `vixygrey-agent notify` to `http://127.0.0.1:2586/alerts`), alongside host timers checking `/` and `/srv` disk usage (> 75% threshold, publishing `VixygreyServer/DiskUsagePercent` via `vixygrey-agent metric put`) and TLS certificate expiration (< 14 days for the reverse proxy and Stalwart).
- **Acceptance Criteria:**
  - All four CloudWatch alarms exist in `OK` state after initial backup completion.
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
| `FR-INFRA-001` | Multi-stack CDK (`us-west-2` + `us-east-2`) | §2.1, §2.2 | ADR-0010, ADR-0012 | `cdk synth` / `cdk deploy --all` |
| `FR-INFRA-002` | Single-AZ NAT-less IPv4 VPC + S3 Endpoint | §2.3 | ADR-0006 | CDK unit test + VPC route check |
| `FR-INFRA-003` | Retained EIP + 8-port Security Group (TCP-only 443) | §2.3 | ADR-0006, ADR-0007 | `scripts/verify.sh` (`nmap`) |
| `FR-INFRA-004` | `t4g.medium`, custom NixOS AMI, 30 GB root, IMDSv2 hop=2, `/srv` by label | §2.7, §3.1 | ADR-0005, ADR-0008, ADR-0020 | `amazon-init` off + IMDS + `/srv` label mount check |
| `FR-INFRA-006` | Staging config support + IAM Identity Center permission sets | §2.1, §2.11, §5.4 | ADR-0004, ADR-0019 | `cdk synth -c configFile=...` |
| `FR-HOST-001` | Flake-defined NixOS host (`nixos-26.11`), custom AMI, pinned UIDs/GIDs | §3.1 | ADR-0020 | `nix flake check`, `statix`, `deadnix`, AMI boot test |
| `FR-HOST-002` | CI ARM64 build, signed S3 binary cache, OIDC + `Selfhost-Switch` deploy | §2.12, §3.1 | ADR-0020 | Merge-to-`main` pull switch + signature rejection check |
| `FR-HOST-003` | Profile generation rollback (`configurationLimit = 10`) & kernel-diff reboot | §3.1, §5.3 | ADR-0020 | SSM rollback to generation `N-1` + kernel-diff check |
| `FR-STORAGE-001` | Three server-accessed primary S3 buckets (`bucketPrefix`) | §2.4 | ADR-0009, ADR-0019 | CDK unit test + `aws s3api` checks |
| `FR-STORAGE-002` | CORS on `${bucketPrefix}-ente-photos` | §2.4 | — | `curl -X OPTIONS` preflight check |
| `FR-STORAGE-003` | Cross-region photo and drive replication to `us-east-2` | §2.4 | ADR-0012, ADR-0019 | Upload replication, delete-marker & `AccessDenied` tests |
| `FR-STORAGE-004` | Client-encrypted direct drive bucket (`-drive`, Intelligent-Tiering) | §2.4 | ADR-0019 | CDK lifecycle/CRR test + zero instance-role access check |
| `FR-STORAGE-005` | Cold archive bucket (`-archive`, Object Lock governance 1y, Deep Archive) | §2.4 | ADR-0019 | CDK Object Lock test + delete-denial check |
| `FR-NET-001` | WireGuard `10.8.0.0/24` + `.secrets/clients/` profiles | §3.3, §5.3 | ADR-0001 | `wg show` + peer ping + un-masqueraded proxy check |
| `FR-NET-002` | Native NixOS `nftables` firewall, uplink-only NAT, bind isolation | §3.2 | ADR-0007, ADR-0016, ADR-0020 | External `nmap` + `ss -tulnp` bind check |
| `FR-NET-003` | Split-horizon DNS on Blocky from canonical `serviceHostnames` (9 names) | §4.2 | ADR-0016, ADR-0019 | `dig @10.8.0.1` vs `dig @1.1.1.1` for all hostnames |
| `FR-NET-004` | Reverse proxy (Caddy; Ferron deferred) TCP-only TLS & VPN-gated admin paths | §4.3, App. A | ADR-0016, ADR-0018, ADR-0019 | Off-VPN (`404`, incl. spoofed XFF) vs On-VPN (`200`/`302`) |
| `FR-SVC-001` | Native Forgejo LTS (or pending Soft-Serve) + scoped deploy keys + branch protection | §4.4 | ADR-0007, ADR-0013..0015, ADR-0020 | Deploy key clone/push + force-push rejection |
| `FR-SVC-002` | Stalwart 1.x declarative config + Route 53 DNS-01 + S3 + SES | §2.8, §4.6 | ADR-0002, ADR-0009, ADR-0020 | External mail SPF/DKIM/DMARC + JMAP/DAV |
| `FR-SVC-004` | Ente (`services.ente` or loopback OCI + PostgreSQL) on S3 | §4.8 | ADR-0003, ADR-0012, ADR-0020 | Photo upload + CRR + public album check |
| `FR-SVC-005` | ntfy 2.x (`services.ntfy-sh`) declarative auth (`*:up*:write-only`) + `127.0.0.1:2586` | §4.5 | ADR-0020 | Anonymous `/up*` POST + loopback `/alerts` POST |
| `FR-SVC-006` | FreshRSS (pending Miniflux) + Linkding (pending keep/drop) | §4.7 | ADR-0020 | GReader API auth + bookmark check |
| `FR-SVC-008` | Desktop Bedrock via IAM Identity Center | §2.7, §2.11, §5.4 | ADR-0004 | `aws bedrock` call via desktop SSO |
| `FR-CLIENT-001` | Zero-knowledge `rclone crypt` desktop bisync, media mount, archive & Termux | §2.11, §4.9 | ADR-0013, ADR-0019 | Encrypted object inspection, bisync `--resync`, archive restore |
| `NFR-SEC-001` | Zero secrets/metadata in Git; SSM `/vixygrey-server/*` | §2.5, §3.3, §5.3 | — | CI `gitleaks` + `check-privacy.sh` |
| `NFR-SEC-002` | Explicit S3 `Deny` + zero drive/archive access + dual SSM path ARN | §2.7 | ADR-0019, ADR-0020 | Version-delete denial + `get-parameters-by-path` |
| `NFR-SEC-003` | Native NixOS modules first; loopback-only digest-pinned `oci-containers` | §4.1 | ADR-0017, ADR-0018, ADR-0020 | `ss -tulnp` + `podman inspect` (if any OCI active) |
| `NFR-SEC-004` | Stalwart Auto-ban + Git SSH `nftables` rate limit | §3.2, §4.6 | — | Stalwart config check + SSH burst test |
| `NFR-SEC-005` | Supply-chain pinning via `flake.lock`, Nix hashes & signed binary cache | §3.1 | ADR-0018, ADR-0020 | `nix flake check` + unsigned path rejection |
| `NFR-SEC-006` | Device IAM Identity Center (`DriveSync`/`ArchiveWrite`), phone fallback, crypt key escrow | §2.11, §4.9 | ADR-0013, ADR-0019 | Policy deny tests + escrow/lost-device runbooks |
| `NFR-SEC-007` | Systemd sandboxing (`ProtectSystem=strict`, etc.; exposure `<= 4.0`) | §4.1 | ADR-0020 | `systemd-analyze security <unit>` |
| `NFR-SEC-008` | Zero secrets in `/nix/store`; tmpfs `/run/secrets` `0400` via `selfhost-secrets.service` | §3.3 | ADR-0020 | `mount` + `stat /run/secrets/*` + store audit |
| `NFR-PRIV-001` | Journald 14d/256M cap + reverse proxy access logs off | §3.1, §4.3 | ADR-0018, ADR-0020 | Journald config + proxy config validation |
| `NFR-RES-001` | < 2.0 GB native service memory + 30 GB root `nix.gc` + 2 GB swap | §3.1, §4.1 | ADR-0018, ADR-0019, ADR-0020 | `free -m` + `nix.gc` timer check |
| `NFR-BKP-001` | Nightly online dumps + `rustic` TOML backup + weekly `restic check` (`backup.nix`) | §5.1 | ADR-0018, ADR-0019, ADR-0020 | `backup.service` + `restic snapshots` + `restic check` |
| `NFR-BKP-002` | RPO 24h / RTO <= 2h + alternating `rustic`/`restic` restore drills (`T5.6`) | §5.1 | ADR-0018, ADR-0020 | Full bare-metal restore drill (both tools) |
| `NFR-OPS-001` | Weekly `flake.lock` PRs + `Selfhost-Switch` + kernel-diff `05:30 UTC` reboot | §3.1, §4.1 | ADR-0017, ADR-0020 | `system.autoUpgrade = false` + weekly lock workflow |
| `NFR-OPS-002` | CloudWatch alarms, DLM snapshots, systemd `OnFailure` ntfy/metric timers | §2.9, §5.2 | ADR-0018, ADR-0020 | Alarm state + `OnFailure` trigger check |
| `NFR-OPS-003` | Total cost, `UsageTypeGroup` egress, and Marketplace/AI Bedrock budgets | §2.10 | — | CDK budget assertion + AI budget verification |
| `NFR-OPS-004` | Chrony (`services.chrony`) locked to Amazon Time Sync `169.254.169.123` | §3.1 | ADR-0020 | `chronyc tracking` verification |
