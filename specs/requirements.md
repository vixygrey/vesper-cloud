# System Requirements Specification (SRS)

- **Project:** `vixygrey-server`
- **Status:** Baseline (Rev 3 + Design Review Remediation + ADR-0018 Rust Tooling + ADR-0019 File Storage via `rclone crypt`)
- **Target Region:** `us-west-2` (primary), `us-east-2` (photo and drive replicas)
- **Precedence:** Normative for acceptance criteria (see [`AGENTS.md`](../AGENTS.md) §5)
- **References:** [`specs/design.md`](./design.md), [`specs/adr/README.md`](./adr/README.md), [`OVERVIEW.md`](../OVERVIEW.md)

---

## 1. Purpose, Scope, and Conventions

### 1.1 System Purpose

`vixygrey-server` replaces commercial cloud services (mail, calendar, contacts, cloud drive, photo backup, Git hosting, password/secret sync, push notifications, RSS, bookmarks, private DNS, and VPN egress) with modular, open-source services running on a single hardened AWS Graviton (`t4g.medium`) instance. Infrastructure is provisioned declaratively with AWS CDK (TypeScript), and services run exclusively as rootful Podman 4.9 systemd Quadlets on Ubuntu 24.04 LTS.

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

#### `FR-INFRA-004`: Graviton Compute Instance, IMDSv2 Hop Limit, and Deterministic `/srv` Volume
- **Priority:** Must
- **References:** SDS §2.7, §3.1; ADR-0005, ADR-0008
- **Description:** `ComputeConstruct` must launch a `t4g.medium` (2 vCPU, 4 GiB RAM, ARM64) instance running Canonical Ubuntu 24.04 LTS ARM64 resolved via SSM parameter `/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id`. The launch template must enforce:
  - `requireImdsv2: true`
  - `httpPutResponseHopLimit: 2` (so rootful Podman bridge containers can reach IMDSv2 for instance profile credentials)
  - `creditSpecification: unlimited`
  - Encrypted 20 GB `gp3` root volume (`/dev/sda1`)
  - Separate standalone `ec2.Volume` (40 GB `gp3`, encrypted, `RemovalPolicy.RETAIN`, tagged `DlmSnapshot: daily`) attached to the instance and mounted at `/srv` using its deterministic Nitro volume ID device path (`/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol<id>`), formatted only when empty (`blkid` returns non-zero).
- **Acceptance Criteria:**
  - Instance metadata queries without an IMDSv2 token fail (`HTTP 401`).
  - A container attached to `selfhosted.network` obtains temporary AWS credentials from IMDSv2 (`hop limit = 2`).
  - `/srv` is mounted by deterministic volume ID and persists across deliberate instance replacement.

#### `FR-INFRA-005`: Constant UserData Loader, Rust Host Agent Delivery, and Non-Replacing Config Deploys
- **Priority:** Must
- **References:** SDS §2.6, §2.7, §3.1, §3.4; ADR-0018
- **Description:** `ConfigBundleConstruct` must package the `host/` directory as a CDK S3 asset (`s3_assets.Asset`) and publish both its S3 URI (`s3://<bucket>/<key>`) to `/vixygrey-server/bundle/s3-uri` and its SHA-256 checksum to `/vixygrey-server/bundle/sha256` (non-secret SSM `String` parameters). `ComputeConstruct` must enable EC2 instance metadata tags (`instanceMetadataTags: 'enabled'`) on the LaunchTemplate and attach instance tags `VixygreyAgentUrl` and `VixygreyAgentSha256` pointing to the pinned `aarch64-unknown-linux-musl` GitHub release of `vixygrey-agent`. EC2 UserData must remain constant across `host/` edits and agent version bumps (so config-only `cdk deploy` never replaces the instance), stay under 2 KB, install **no AWS CLI**, read `VixygreyAgentUrl` and `VixygreyAgentSha256` via IMDSv2, download and verify the `vixygrey-agent` SHA-256 checksum (failing closed on mismatch), run `vixygrey-agent bundle fetch` to download/verify/extract the bundle to `/opt/vixygrey-server/host`, and invoke `bootstrap.sh`. Subsequent config deploys must invoke `vixygrey-agent bundle fetch` and `bootstrap.sh` via SSM Run Command without replacing the instance.
- **Acceptance Criteria:**
  - Modifying files under `host/` or updating `VixygreyAgentUrl`/`VixygreyAgentSha256` tags and running `cdk diff` shows zero replacement of `AWS::EC2::Instance`.
  - A fresh instance boots to a working Phase 1 stack with **no AWS CLI installed** (`! command -v aws`).
  - UserData fails closed if the downloaded `vixygrey-agent` binary checksum does not match `VixygreyAgentSha256`.
  - Re-running `/opt/vixygrey-server/host/bootstrap.sh` converges host configs and Quadlets idempotently without dropping active WireGuard sessions.
#### `FR-INFRA-006`: Pre-Production Staging Support and IAM Identity Center Bedrock Governance
- **Priority:** Should
- **References:** SDS §2.1, §5.4; ADR-0004
- **Description:** The CDK app must accept an alternate config file (`cdk/config.staging.json`, gitignored) so infrastructure and bootstrap changes can be tested in a throwaway staging account or subdomain before production rollout. Desktop Bedrock access (`BedrockInvoke` permission set) must be defined as IaC (an optional `sso.CfnPermissionSet` construct when deployed in the Identity Center management/delegated account) or as an exact auditable policy document in the client setup docs.
- **Acceptance Criteria:**
  - `npx cdk synth -c configFile=config.example.json` synthesizes cleanly with placeholder inputs.
  - The `BedrockInvoke` policy grants only `bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream`, `bedrock:Converse`, and `bedrock:ConverseStream` on target inference-profile and foundation-model ARNs.

#### `FR-HOST-001`: Rust Host Agent (`vixygrey-agent`) Replacing Host AWS CLI and `envsubst`
- **Priority:** Must
- **References:** SDS §3.1, §3.4, §5.1, §5.2; ADR-0018
- **Description:** A single static Rust binary (`agent/`, compiled for `aarch64-unknown-linux-musl` with `rustls` only and zero OpenSSL dependency, using the AWS SDK for Rust) must execute all host-side AWS API calls, strict template rendering, host fact resolution, metric publishing, and alert notifications:
  - `bundle fetch`: reads `/vixygrey-server/bundle/s3-uri` and `/vixygrey-server/bundle/sha256` from SSM, downloads the bundle from S3, verifies its SHA-256 checksum (failing closed on mismatch), and extracts atomically into `/opt/vixygrey-server/host`.
  - `secrets render`: executes paginated recursive decrypted `GetParametersByPath /vixygrey-server`, renders templates through a **strict** template engine where every template declares an explicit variable allowlist and any undefined or non-allowlisted variable is a hard error, writes outputs atomically with explicit file mode/owner (`0600 root:root` for secrets), and writes `/etc/vixygrey-server/host.env`.
  - `host facts`: resolves `PRIVATE_IP` (IMDSv2), `UPLINK_IFACE` (default IPv4 route), deterministic `/srv` EBS device path (`/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_...`), and `HOSTED_ZONE_ID`.
  - `metric put`: publishes custom metrics to CloudWatch namespace `VixygreyServer` (backup heartbeat, disk usage).
  - `notify`: posts structured alerts to ntfy loopback `http://127.0.0.1:2586/alerts` using the bearer token from rendered secrets.
  All secret-bearing types in `agent/` must implement redacting `Debug` so secret values are never logged. CI must enforce `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`, `cargo deny check`, `cargo audit`, and reproducible tagged `aarch64-unknown-linux-musl` releases.
- **Acceptance Criteria:**
  - Unit tests confirm a template referencing an undefined or non-allowlisted variable fails `secrets render` with a clear error and writes zero output files.
  - Secret types format as `[REDACTED]` in `Debug` output and never appear in logs or error strings.
  - `vixygrey-agent bundle fetch`, `secrets render`, `host facts`, `metric put`, and `notify` succeed on the ARM64 host without AWS CLI or `envsubst` installed.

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

#### `FR-NET-002`: Host Firewall (`nftables`), Netavark Coexistence, and Bind Address Isolation
- **Priority:** Must
- **References:** SDS §3.2; ADR-0007, ADR-0016
- **Description:** The host must load an isolated `table inet vixygrey_server` nftables ruleset without executing a global `flush ruleset` (so `systemctl reload nftables` never deletes Podman/netavark tables). Policies must enforce default `drop` on `input` and `forward`:
  - `input`: accept `established,related`, `iif lo`, `iif wg0 ip saddr 10.8.0.0/24`, container DNS-only requests (`iifname "podman*" ip daddr 10.89.0.1 { udp, tcp } dport 53`), host-served public UDP `51820` (WireGuard), and rate-limited essential ICMP. Containers must **not** have blanket access to host `sshd` or `10.8.0.1` admin listeners.
  - `forward`: accept `established,related`, DNAT'd public container flows (`ct status dnat ct original proto-dst { 25, 80, 443, 465, 587, 993 }` and rate-limited `ct status dnat ct original proto-dst 22 ct state new`), `iif wg0`, and `iif podman*`.
  - `postrouting`: masquerade `ip saddr 10.8.0.0/24` strictly on the uplink interface (`oifname "${UPLINK_IFACE}"`), never on `wg0` or `podman*`.
  - Host `sshd` (with Ubuntu 24.04 `ssh.socket` disabled) must bind strictly to `ListenAddress 10.8.0.1` (port 22). Forgejo rootless container SSH must bind strictly to `<private-eni-ip>:22` (forwarding to container port `2222`). Blocky (`:53`) must bind strictly to `10.8.0.1`.
- **Acceptance Criteria:**
  - External internet connections to Caddy (`80/443`), Forgejo (`22`), and Stalwart (`25/465/587/993`) succeed through the `forward` chain DNAT allowlist.
  - Running `systemctl reload nftables` preserves all published Podman container ports.
  - Connecting to `<EIP>:22` reaches Forgejo's SSH server; connecting to `10.8.0.1:22` over WireGuard reaches host `sshd`.
  - A container on `selfhosted.network` cannot establish a TCP connection to `10.8.0.1:22`.
  - `ss -tulnp` confirms `sshd` and Blocky bind exclusively to `10.8.0.1`.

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
  1. Include an explicit `Deny` policy statement for `s3:DeleteObjectVersion`, `s3:PutBucketVersioning`, `s3:PutLifecycleConfiguration`, `s3:PutBucketPolicy`, and `s3:DeleteBucket` across all three server-accessed primary buckets (`ente-photos`, `mail-blobs`, `ec2-backups`), and hold **zero** access to `${bucketPrefix}-drive`, `${bucketPrefix}-drive-replica`, `${bucketPrefix}-archive`, or `${bucketPrefix}-ente-photos-replica`.
  2. Grant `ssm:GetParametersByPath` / `ssm:GetParameter(s)` on **both** `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server` and `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/*` (required by AWS IAM for `--path /vixygrey-server`).
- **Acceptance Criteria:**
  - Attempting `aws s3api delete-object --bucket ${bucketPrefix}-ec2-backups --key <k> --version-id <v>` from the EC2 instance fails with an explicit deny error.
  - `aws ssm get-parameters-by-path --path /vixygrey-server --recursive --with-decryption` succeeds from the EC2 instance.

#### `NFR-SEC-003`: Declarative Hardened Rootful Podman Quadlets, Digest Pinning, and OCI Runtime Policy
- **Priority:** Must
- **References:** SDS §4.1; ADR-0017, ADR-0018
- **Description:** Every container service must be defined as a rootful Podman 4.9 systemd Quadlet (`.container` / `.network` units only; never Docker) using fully-qualified, exact-version + `@sha256:<digest>` pinned image references updated solely via Renovate PRs (`AutoUpdate=registry` omitted; `podman-auto-update.timer` disabled). Each `.container` unit must set:
  - `NoNewPrivileges=true`
  - `DropCapability=ALL` (adding back only minimal required capabilities; zero for rootless images such as Forgejo rootless)
  - `ReadOnly=true` where supported by the container image
  - `PodmanArgs=--memory=<budget>`
  - Volume mounts without SELinux `:Z` relabel flags (Ubuntu 24.04 uses AppArmor)
  - Evaluate and enable `UserNS=auto` where compatible with host volume UID mapping.
  - **OCI Runtime (`ADR-0018` C4):** `crun` remains the Podman default runtime until `youki` (installed from `host/manifest/binaries.toml`) passes the Phase 5 7-day staging soak (`T5.7`) verifying systemd cgroup v2 support, security/memory enforcement, Renovate/Quadlet upgrade + rollback, and overhead parity. Once promoted via `/etc/containers/containers.conf` (`[engine] runtime = "youki"`), any service that misbehaves under `youki` receives a documented per-container `PodmanArgs=--runtime=crun` override.
- **Acceptance Criteria:**
  - `/usr/libexec/podman/quadlet -dryrun` passes in CI for all rendered Quadlets.
  - `podman inspect` on each running container confirms exact digest match, memory limits, `NoNewPrivileges`, dropped capabilities, and active OCI runtime.
#### `NFR-SEC-004`: Authentication Abuse and Rate-Limiting Controls
- **Priority:** Must
- **References:** SDS §3.2, §4.6
- **Description:** Public-facing authentication endpoints must enforce automated abuse throttling:
  - Stalwart's built-in Auto-ban must be enabled to block source IPs after repeated failed IMAP/SMTP/JMAP/WebUI sign-in attempts (with Caddy forwarding client IPs via trusted proxy headers).
  - Host `nftables` must enforce a new-connection rate limit (`15/minute`, burst `30`) on public TCP port `22` (Forgejo Git SSH).
- **Acceptance Criteria:**
  - Stalwart Auto-ban configuration is active in the applied declarative plan.
  - Bursting new TCP connections to `<EIP>:22` beyond the limit triggers `nftables` rate limiting.

#### `NFR-SEC-005`: Supply-Chain Verification for Non-Apt Host Binaries
- **Priority:** Must
- **References:** SDS §3.5; ADR-0018
- **Description:** Every non-apt executable installed on the host (`rustic`, `youki`, `vixygrey-agent`, and any future standalone binary) must be pinned to an exact release version, target triple (`aarch64-unknown-linux-musl` or `aarch64-unknown-linux-gnu`), download URL, and SHA-256 digest in a single tracked manifest (`host/manifest/binaries.toml`). Host installation scripts must verify the SHA-256 digest before placing or executing any binary and must fail closed on any checksum mismatch or missing entry. Renovate (or an equivalent automated PR workflow) must track version bumps and update both version and SHA-256 via Pull Requests.
- **Acceptance Criteria:**
  - Zero unverified `curl | sh` or unpinned release downloads exist in UserData, `bootstrap.sh`, or `scripts/`.
  - Corrupting a binary checksum in a test causes the installer to abort with non-zero exit code without writing to `/usr/local/bin/`.

#### `NFR-SEC-006`: Device S3 Identity Least Privilege and `rclone crypt` Key Custody
- **Priority:** Must
- **References:** SDS §2.11, §4.9; ADR-0004, ADR-0013, ADR-0019
- **Description:** Client devices must access S3 buckets with narrow, revocable credentials and strict offline key custody (numbered `NFR-SEC-006` following `NFR-SEC-005` binary supply-chain verification):
  1. **Desktop IAM Identity Center:** Provision two permission sets alongside `BedrockInvoke`: `DriveSync` (`s3:ListBucket`, `GetObject`, `PutObject`, `DeleteObject`, `AbortMultipartUpload`, `ListBucketMultipartUploads` on `${bucketPrefix}-drive` only; explicit `Deny` on `s3:DeleteObjectVersion`, `PutBucket*`, `PutLifecycleConfiguration`, `PutBucketVersioning`) and `ArchiveWrite` (`s3:ListBucket`, `PutObject`, `GetObject`, `RestoreObject`, `AbortMultipartUpload` on `${bucketPrefix}-archive` only; explicit `Deny` on `s3:DeleteObject*`, `PutObjectRetention`, `BypassGovernanceRetention`, `PutBucket*`). `rclone` uses `env_auth = true` with the AWS SSO profile (verified on AWS SDK for Go v2; `aws configure export-credentials` documented as fallback).
  2. **Phone (Termux):** Prefer IAM Identity Center device-code login (`DriveSync` only). If interactive re-login proves unworkable on mobile, a dedicated IAM user `vixygrey-server-phone-drive` scoped solely to the `DriveSync` policy (zero archive or replica access) is permitted as a documented exception, with its key stored only in the phone's secret manager entry, rotated every 90 days, and revoked via the lost-device runbook.
  3. **Crypt Key Custody:** Separate passwords and salts for `drive-crypt` and `archive-crypt` must be stored in the Git-synced secret manager AND backed up in offline physical/hardware escrow alongside the `rustic`/`restic` repository password. Neither key pair may ever be written to AWS SSM Parameter Store or the EC2 host.
- **Acceptance Criteria:**
  - CDK / IAM policy assertions confirm `DriveSync` denies version deletion and bucket policy/lifecycle changes, `ArchiveWrite` denies all deletes and Object Lock bypasses, and neither grants access to replica buckets.
  - `docs/runbooks/crypt-key-escrow.md` and `docs/runbooks/lost-device.md` document key escrow, recovery, SSO session revocation, and `phone-drive` key revocation.

---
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

#### `NFR-RES-001`: 4 GiB Memory Footprint and Swap Safety Net
- **Priority:** Must
- **References:** SDS §3.1, §4.1; OVERVIEW §15.1; ADR-0018, ADR-0019
- **Description:** Container memory caps must sum to approximately 2.0-2.1 GiB across 10 containers (`caddy` 64M, `stalwart` 384M, `forgejo` 384M, `ente-museum` 192M, `ente-web` 96M, `postgres` 256M, `ntfy` 48M, `freshrss` 128M, `linkding` 192M, `blocky` 160M-256M measured in Phase 1; removing SFTPGo and Syncthing per `ADR-0019` frees ~320 MB), leaving > 1.5 GiB for page cache and burst alongside ~350 MB for the OS. `bootstrap.sh` must configure a 2 GiB swapfile (`/swapfile`, `vm.swappiness=10`) and a weekly `podman image prune` timer to keep the 20 GB root volume clean.
- **Acceptance Criteria:**
  - `free -m` on the running host shows 2 GiB of active swap and at least 1,000 MB of available memory under steady-state load with all 10 containers running.
---

### 3.4 Backup and Disaster Recovery (`NFR-BKP`)

#### `NFR-BKP-001`: Nightly Application-Consistent `rustic` Backup to S3 with Independent `restic` Verification
- **Priority:** Must
- **References:** SDS §5.1; ADR-0018, ADR-0019
- **Description:** Tool-neutral `backup.timer` (`OnCalendar=*-*-* 03:15:00 UTC`, `Persistent=true`) and `backup.service` must run `/usr/local/sbin/backup-to-s3.sh` with `set -Eeuo pipefail`, a `systemd-inhibit --what=shutdown` lock preventing unattended-upgrades reboots from interrupting pruning, and an `EXIT` trap guaranteeing safe cleanup (and restarting any stopped unit if applicable). The backup job must:
  1. Never auto-run repository `init` (repository initialization is an explicit one-time deploy step).
  2. Create application-consistent dumps in `/srv/_dumps` (`sqlite3 .backup` for Forgejo, ntfy, FreshRSS, and Linkding; `podman exec postgres pg_dumpall | zstd`; Stalwart 1.x built-in online RocksDB checkpoint backup to `/srv/_dumps/stalwart` with zero mail downtime) and `fsync`.
  3. Run pinned `rustic` (installed via `host/manifest/binaries.toml`) with TOML profile `/etc/rustic/vixygrey-server.toml` (referencing `/etc/vixygrey-server/secrets/restic.password`, `0600 root:root`, sourced from SSM `/vixygrey-server/restic/password`) to back up `/srv`, `/etc/wireguard`, `/etc/containers/systemd`, and `/etc/vixygrey-server` (excluding live SQLite/RocksDB/Postgres files and `/etc/vixygrey-server/secrets/*`) to `${bucketPrefix}-ec2-backups` using IMDSv2 instance-profile credentials (zero static S3 keys).
  4. Enforce retention via `rustic forget --prune` (`keep-daily = 7`, `keep-weekly = 4`, `keep-monthly = 6`).
  5. Keep `restic` installed from Ubuntu apt as an independent second implementation and execute `restic check --read-data-subset=5%` weekly against the repository written by `rustic`. A failure in either tool raises a high-priority alert.
  6. Publish CloudWatch custom metric `VixygreyServer/BackupSuccess = 1` via `vixygrey-agent metric put` and send a low-priority ntfy notification via `vixygrey-agent notify` (loopback `http://127.0.0.1:2586/alerts`) on success, or a high-priority notification on failure.
- **Acceptance Criteria:**
  - A snapshot written by `rustic` is listed by `restic snapshots` and passes `restic check --read-data-subset=5%`.
  - Manual invocation of `/usr/local/sbin/backup-to-s3.sh` completes with exit code `0`, publishes `VixygreyServer/BackupSuccess`, and delivers the ntfy alert without AWS CLI installed.
  - Simulating a mid-script failure leaves Stalwart running and delivers a high-priority failure alert to ntfy.
  - `EC2-VixygreyServer-Role` remains denied object-version purge (`NFR-SEC-002`).

#### `NFR-BKP-002`: RPO / RTO Targets and Mandatory Go-Live Bare-Metal Restore Drill
- **Priority:** Must
- **References:** SDS §5.1; OVERVIEW §10.1, §10.4; ADR-0018
- **Description:** The system must achieve an RPO of <= 24 hours for EBS-resident data, an RPO of ~0 (with 30-day version rollback) for S3-resident data, and an RTO of <= 2 hours for a full bare-metal restore onto a fresh EC2 instance. Because WireGuard keys and the Elastic IP are preserved in SSM and CDK respectively, restoring onto a replacement instance must require zero configuration changes on desktop or mobile clients. `docs/runbooks/restore.md` must document restoration with both `rustic` and `restic`. A full restore drill onto a fresh instance is a mandatory Phase 5 go-live gate (`T5.6`), and quarterly drills thereafter alternate between `rustic` and `restic`.
- **Acceptance Criteria:**
  - Full restore drills using `rustic` and using `restic` both complete within 2 hours, and existing WireGuard peers, Git remotes, mail clients, and Ente apps reconnect without client-side edits.
---

### 3.5 Patching, Time Sync, Monitoring, and Cost Control (`NFR-OPS`)

#### `NFR-OPS-001`: Controlled Host OS and Container Patching
- **Priority:** Must
- **References:** SDS §3.1, §4.1; ADR-0017
- **Description:**
  - Host OS security updates apply automatically via `unattended-upgrades` (Ubuntu security pocket) with automatic reboots scheduled at `05:30 UTC` (well outside the `03:15 UTC` backup and `04:00 UTC` DLM snapshot windows, reinforced by `systemd-inhibit`).
  - Container images are updated strictly through Renovate Pull Requests bumping exact versions and SHA256 digests (`podman-auto-update.timer` stays disabled).
- **Acceptance Criteria:**
  - `unattended-upgrades` sets `Automatic-Reboot "true"` and `Automatic-Reboot-Time "05:30"`.
  - `systemctl is-enabled podman-auto-update.timer` returns `disabled`.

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
| `FR-INFRA-004` | `t4g.medium`, IMDSv2 hop=2, deterministic `/srv` volume | §2.7, §3.1 | ADR-0005, ADR-0008 | `scripts/verify.sh` (IMDS + `/dev/disk/by-id` mount) |
| `FR-INFRA-005` | Constant UserData + IMDSv2 agent tags + SSM bundle URI/SHA-256 (no AWS CLI) | §2.6, §2.7, §3.4 | ADR-0018 | `cdk diff` zero-replace test + `! command -v aws` |
| `FR-INFRA-006` | Staging config support + `BedrockInvoke` IAM policy | §2.1, §5.4 | ADR-0004 | `cdk synth -c configFile=...` |
| `FR-HOST-001` | Rust host agent (`vixygrey-agent`: bundle, strict render, facts, metrics, notify) | §3.1, §3.4 | ADR-0018 | Cargo unit tests + CI (`clippy`, `deny`, `audit`) + ARM64 boot |
| `FR-STORAGE-001` | Three server-accessed primary S3 buckets (`bucketPrefix`) | §2.4 | ADR-0009, ADR-0019 | CDK unit test + `aws s3api` checks |
| `FR-STORAGE-002` | CORS on `${bucketPrefix}-ente-photos` | §2.4 | — | `curl -X OPTIONS` preflight check |
| `FR-STORAGE-003` | Cross-region photo and drive replication to `us-east-2` | §2.4 | ADR-0012, ADR-0019 | Upload replication, delete-marker & `AccessDenied` tests |
| `FR-STORAGE-004` | Client-encrypted direct drive bucket (`-drive`, Intelligent-Tiering) | §2.4 | ADR-0019 | CDK lifecycle/CRR test + zero instance-role access check |
| `FR-STORAGE-005` | Cold archive bucket (`-archive`, Object Lock governance 1y, Deep Archive) | §2.4 | ADR-0019 | CDK Object Lock test + delete-denial check |
| `FR-NET-001` | WireGuard `10.8.0.0/24` + `.secrets/clients/` profiles | §3.3, §5.3 | ADR-0001 | `wg show` + peer ping + un-masqueraded Caddy check |
| `FR-NET-002` | `nftables` DNAT `forward`, uplink-only NAT, netavark coexistence | §3.2 | ADR-0007, ADR-0016 | External connect + `systemctl reload nftables` + `ss -tulnp` |
| `FR-NET-003` | Split-horizon DNS on Blocky from canonical `serviceHostnames` (9 names) | §4.2 | ADR-0016, ADR-0019 | `dig @10.8.0.1` vs `dig @1.1.1.1` for all hostnames |
| `FR-NET-004` | Reverse proxy (Caddy; Ferron deferred) TCP-only TLS & VPN-gated admin paths | §4.3, App. A | ADR-0016, ADR-0018, ADR-0019 | Off-VPN (`404`, incl. spoofed XFF) vs On-VPN (`200`/`302`) |
| `FR-SVC-001` | Forgejo rootless LTS + scoped deploy keys + branch protection | §4.4 | ADR-0007, ADR-0013..0015 | Deploy key clone/push + force-push rejection |
| `FR-SVC-002` | Stalwart 1.x declarative plan + Route 53 DNS-01 + S3 + SES | §2.8, §4.6 | ADR-0002, ADR-0009 | External mail SPF/DKIM/DMARC + JMAP/DAV |
| `FR-SVC-004` | Ente (`ghcr.io/ente/*`, `ENTE_API_ORIGIN`, Postgres) on S3 | §4.8 | ADR-0003, ADR-0012 | Photo upload + CRR + public album check |
| `FR-SVC-005` | ntfy 2.x declarative auth (`*:up*:write-only`) + `127.0.0.1:2586` | §4.5 | — | Anonymous `/up*` POST + loopback `/alerts` POST |
| `FR-SVC-006` | FreshRSS (GReader API) + Linkding | §4.7 | — | GReader API auth + bookmark creation |
| `FR-SVC-008` | Desktop Bedrock via IAM Identity Center | §2.7, §5.4 | ADR-0004 | `aws bedrock` call via desktop SSO |
| `FR-CLIENT-001` | Zero-knowledge `rclone crypt` desktop bisync, media mount, archive & Termux | §2.11, §4.9 | ADR-0013, ADR-0019 | Encrypted object inspection, bisync `--resync`, archive restore |
| `NFR-SEC-001` | Zero secrets/metadata in Git; SSM `/vixygrey-server/*` `0600` | §2.5, §5.3 | — | CI `gitleaks` + `check-privacy.sh` + host stat |
| `NFR-SEC-002` | Explicit S3 `Deny` + zero drive/archive access + dual SSM path ARN | §2.7 | ADR-0019 | Version-delete denial + `get-parameters-by-path` |
| `NFR-SEC-003` | Hardened Podman Quadlets, digest pinning (Renovate), and `crun`/gated `youki` policy | §4.1 | ADR-0017, ADR-0018 | CI `quadlet -dryrun` + `podman inspect` + `T5.7` soak |
| `NFR-SEC-004` | Stalwart Auto-ban + Forgejo SSH `nftables` rate limit | §3.2, §4.6 | — | Stalwart plan check + SSH burst test |
| `NFR-SEC-005` | Pinned SHA-256 manifest (`host/manifest/binaries.toml`) fail-closed install | §3.5 | ADR-0018 | Checksum-mismatch fail-closed test + Renovate tracking |
| `NFR-SEC-006` | Device IAM Identity Center (`DriveSync`/`ArchiveWrite`), phone fallback, crypt key escrow | §2.11, §4.9 | ADR-0013, ADR-0019 | Policy deny tests + escrow/lost-device runbooks |
| `NFR-PRIV-001` | Journald 14d/256M cap + reverse proxy access logs off | §3.1, §4.3 | ADR-0018 | Journald config + proxy config validation |
| `NFR-RES-001` | 2.0-2.1 GB container cap sum (10 containers) + 2 GB swap | §3.1, §4.1 | ADR-0018, ADR-0019 | `podman stats` + `free -m` check |
| `NFR-BKP-001` | Nightly online dumps + `rustic` TOML backup + weekly `restic check` + `backup.timer` | §5.1 | ADR-0018, ADR-0019 | `backup-to-s3.sh` + `restic snapshots` + `restic check` |
| `NFR-OPS-001` | `unattended-upgrades` (05:30 UTC) + Renovate PRs (no auto-update) | §3.1, §4.1 | ADR-0017 | Apt config + `podman-auto-update.timer` disabled |
| `NFR-OPS-002` | CloudWatch alarms, DLM snapshots, `vixygrey-agent` ntfy/metric timers | §2.9, §5.2 | ADR-0018 | Alarm state + `OnFailure` trigger check |
| `NFR-OPS-003` | Total cost, `UsageTypeGroup` egress, and Marketplace/AI Bedrock budgets | §2.10 | — | CDK budget assertion + AI budget verification |
| `NFR-OPS-004` | Chrony locked to Amazon Time Sync `169.254.169.123` | §3.1 | — | `chronyc tracking` verification |
