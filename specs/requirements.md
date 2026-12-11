# System Requirements Specification (SRS)

- **Project:** `selfhost-gateway`
- **Status:** Baseline (Rev 3 aligned)
- **Target Region:** `us-west-2` (primary), `us-east-2` (photo replica)
- **References:** [`OVERVIEW.md`](../OVERVIEW.md), [`specs/adr/README.md`](./adr/README.md)

---

## 1. Purpose, Scope, and Conventions

### 1.1 System Purpose

`selfhost-gateway` replaces commercial cloud services (mail, calendar, contacts, cloud drive, photo backup, Git hosting, password/secret sync, push notifications, RSS, bookmarks, private DNS, and VPN egress) with modular, open-source services running on a single hardened AWS Graviton (`t4g.medium`) instance. Infrastructure is provisioned declaratively with AWS CDK (TypeScript), and services run as rootful Podman systemd Quadlets on Ubuntu 24.04 LTS.

### 1.2 Target Client Environment

- **Desktop (Linux / macOS):** Terminal-first environment connecting over split-tunnel WireGuard (with an on-demand full-tunnel profile) and standard protocols (JMAP/IMAP/SMTP, CalDAV/CardDAV, WebDAV, Git over SSH, Google Reader API, ntfy HTTP/WebSocket, and direct Amazon Bedrock API calls via AWS IAM Identity Center).
- **Mobile (de-Googled Android / CalyxOS or GrapheneOS):** Connects via the WireGuard app, uses ntfy as its UnifiedPush distributor, syncs end-to-end encrypted photos with Ente Photos, and accesses the Git-synced secret manager through Termux and its CLI.

### 1.3 Non-Goals (v1)

1. Multi-AZ high availability or automatic failover beyond EC2 instance auto-recovery and backup restoration.
2. Collaborative real-time office document editing (Google Docs/Sheets equivalent).
3. CI/CD job runners on the 4 GiB host (Forgejo Actions are deferred to an external runner).
4. Anonymity-grade VPN routing (the VPN provides trusted egress and DNS filtering, not anonymity).
5. Multi-tenant public signups or enterprise SSO/OIDC identity management.
6. Regulated data processing (HIPAA/PHI, PCI-DSS).

### 1.4 Requirement Conventions

Each requirement carries a stable identifier (`FR-*` for functional requirements, `NFR-*` for non-functional, security, and operational requirements), priority (`Must`, `Should`), linked ADRs/Overview sections, and explicit verification criteria.

---

## 2. Functional Requirements

### 2.1 AWS Infrastructure and Provisioning (`FR-INFRA`)

#### `FR-INFRA-001`: Declarative Multi-Stack CDK Application
- **Priority:** Must
- **References:** OVERVIEW §4, §16; ADR-0010, ADR-0012
- **Description:** The AWS infrastructure must be defined in a TypeScript AWS CDK v2 application (`cdk/`) reading typed configuration from `cdk/config.json` (`domainName`, `awsRegion`, `sesRegion`, `replicaRegion`, `alertEmail`, `vpnPeers`, `bedrockRegions`). It must synthesize two stacks:
  1. `SelfhostStack` deployed to `us-west-2`.
  2. `ReplicaStack` deployed to `us-east-2` owning the cross-region photo replica bucket.
- **Acceptance Criteria:**
  - `npx cdk synth` succeeds without warnings or unresolved environment tokens.
  - `npx cdk deploy --all` provisions both stacks idempotently from a bootstrapped AWS account.

#### `FR-INFRA-002`: Single-AZ NAT-less IPv4 VPC with S3 Gateway Endpoint
- **Priority:** Must
- **References:** OVERVIEW §4.1; ADR-0006
- **Description:** `NetworkingConstruct` must create a dedicated `/24` IPv4 VPC with `maxAzs: 1`, one public subnet, `natGateways: 0`, and no IPv6 CIDR blocks or AAAA records. An S3 Gateway VPC Endpoint must be attached to the public subnet route table so all S3 traffic stays on the AWS network at zero data-transfer cost.
- **Acceptance Criteria:**
  - VPC contains zero NAT gateways and one S3 Gateway Endpoint entry in the public route table.
  - No IPv6 CIDR or IPv6 security group rules exist in the synthesized CloudFormation template.

#### `FR-INFRA-003`: Retained Elastic IP and Public Security Group Allowlist
- **Priority:** Must
- **References:** OVERVIEW §4.1, §4.2; ADR-0006, ADR-0007
- **Description:** `NetworkingConstruct` must allocate an Elastic IP (`CfnEIP` + `CfnEIPAssociation`) with `RemovalPolicy.RETAIN`. The instance security group must allow inbound IPv4 traffic only on:
  - TCP `22` (`0.0.0.0/0`, Forgejo Git SSH)
  - TCP `25` (`0.0.0.0/0`, Stalwart inbound SMTP)
  - TCP `80`, `443` (`0.0.0.0/0`, Caddy HTTP/HTTPS)
  - TCP `465`, `587` (`0.0.0.0/0`, Stalwart SMTP submission)
  - TCP `993` (`0.0.0.0/0`, Stalwart IMAPS)
  - UDP `51820` (`0.0.0.0/0`, WireGuard)
- **Acceptance Criteria:**
  - External `nmap -Pn -p- <EIP>` and UDP scan on `51820` show only those 8 ports open/reachable; all other ports are filtered.
  - Replacing the EC2 instance preserves the Elastic IP address.

#### `FR-INFRA-004`: Graviton Compute Instance and IMDSv2 Hop Limit
- **Priority:** Must
- **References:** OVERVIEW §4.3; ADR-0005, ADR-0008
- **Description:** `ComputeConstruct` must launch a `t4g.medium` (2 vCPU, 4 GiB RAM, ARM64) instance running Canonical Ubuntu 24.04 LTS ARM64 resolved via SSM parameter `/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id`. The launch template must enforce:
  - `requireImdsv2: true`
  - `httpPutResponseHopLimit: 2` (so rootful Podman bridge containers can reach IMDSv2 for instance profile credentials)
  - `creditSpecification: unlimited`
  - Encrypted 20 GB `gp3` root volume (`/dev/sda1`)
  - Encrypted 40 GB `gp3` data volume attached for `/srv` with `RemovalPolicy.RETAIN` (or `SNAPSHOT`)
- **Acceptance Criteria:**
  - Instance metadata queries without an IMDSv2 token fail (`HTTP 401`).
  - A container attached to `selfhosted.network` can obtain temporary AWS credentials from IMDSv2 (`hop limit = 2`).
  - `/srv` is mounted from the dedicated 40 GB EBS volume with `ext4` and persists across instance replacement.

#### `FR-INFRA-005`: S3 Asset Config Bundle and Minimal UserData Loader
- **Priority:** Must
- **References:** OVERVIEW §4.3, §16, §17.2, §17.3
- **Description:** `ConfigBundleConstruct` must package the `host/` directory as a CDK S3 asset (`s3_assets.Asset`). EC2 UserData must remain under 2 KB and act strictly as a loader that installs `awscli` and `jq`, downloads the `host/` bundle from S3 to `/opt/selfhost`, extracts it, and invokes `/opt/selfhost/bootstrap.sh`.
- **Acceptance Criteria:**
  - Updating files under `host/` and running `cdk deploy` updates the S3 asset without replacing the EC2 instance.
  - Re-running `/opt/selfhost/bootstrap.sh` applies configuration updates idempotently.

---

### 2.2 Object Storage and Replication (`FR-STORAGE`)

#### `FR-STORAGE-001`: Primary Versioned S3 Buckets
- **Priority:** Must
- **References:** OVERVIEW §4.4, §9; ADR-0009
- **Description:** `StorageConstruct` must create four buckets in `us-west-2`:
  1. `<domain>-cloud-drive` (SFTPGo storage backend)
  2. `<domain>-ente-photos` (Ente encrypted object store)
  3. `<domain>-mail-blobs` (Stalwart message body and attachment blob store)
  4. `<domain>-ec2-backups` (restic backup repository)
  All four buckets must enforce `BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`, `enforceSSL: true`, `versioned: true`, `RemovalPolicy.RETAIN`, noncurrent version expiration after 30 days, and incomplete multipart upload abortion after 7 days. `<domain>-ec2-backups` must remain in S3 Standard with no Glacier transition.
- **Acceptance Criteria:**
  - All four buckets reject unencrypted HTTP requests and public ACL/policy assignments.
  - Lifecycle rules for 30-day noncurrent expiration and 7-day incomplete multipart abort are active on all four buckets.

#### `FR-STORAGE-002`: Ente Photos Bucket CORS Policy
- **Priority:** Must
- **References:** OVERVIEW §4.4
- **Description:** `<domain>-ente-photos` must configure CORS allowing `GET`, `PUT`, `POST`, `DELETE`, and `HEAD` from origins `https://photos.<domain>` and `https://albums.<domain>`, exposing the `ETag` response header.
- **Acceptance Criteria:**
  - Browser preflight (`OPTIONS`) requests from `https://photos.<domain>` and `https://albums.<domain>` receive matching `Access-Control-Allow-*` and `Access-Control-Expose-Headers: ETag` headers.

#### `FR-STORAGE-003`: Cross-Region Photo Replication to `us-east-2`
- **Priority:** Must
- **References:** OVERVIEW §4.4, §9; ADR-0012
- **Description:** `ReplicaStack` in `us-east-2` must provision `<domain>-ente-photos-replica` with `BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`, `enforceSSL: true`, `versioned: true`, `RemovalPolicy.RETAIN`, and a 90-day noncurrent version expiration lifecycle rule. `StorageConstruct` must configure S3 Cross-Region Replication from `<domain>-ente-photos` to `<domain>-ente-photos-replica` using a dedicated `s3.amazonaws.com` service IAM role. Delete-marker replication must be disabled, and the EC2 instance role must have zero permissions on the replica bucket.
- **Acceptance Criteria:**
  - Objects uploaded to `<domain>-ente-photos` replicate automatically to `<domain>-ente-photos-replica`.
  - Deleting an object in `<domain>-ente-photos` does not replicate a delete marker to `<domain>-ente-photos-replica`.
  - `aws s3 ls s3://<domain>-ente-photos-replica` executed using the EC2 instance profile fails with `AccessDenied`.

---

### 2.3 Network, Firewall, VPN, and Access Control (`FR-NET`)

#### `FR-NET-001`: WireGuard VPN Hub and Peer Profiles
- **Priority:** Must
- **References:** OVERVIEW §5.1; ADR-0001
- **Description:** The host must run WireGuard (`wg-quick@wg0.service`) on `10.8.0.1/24` listening on UDP `51820`, with `net.ipv4.ip_forward=1` and nftables masquerading for `10.8.0.0/24` egress on `eth0`. Server and peer keys must be generated once (`scripts/gen-wireguard.sh`), stored in SSM (`/selfhost/wireguard/server_key`), and never regenerated on reboot or restore. Peers must be allocated as:
  - `10.8.0.2/32`: Phone (full tunnel with per-app streaming exclusions, DNS `10.8.0.1`)
  - `10.8.0.3/32`: Desktop (default split-tunnel profile `AllowedIPs = 10.8.0.0/24` and secondary full-tunnel profile `AllowedIPs = 0.0.0.0/0`, DNS `10.8.0.1`)
  - `10.8.0.4/32`: Spare / recovery peer stored offline
- **Acceptance Criteria:**
  - Desktop and phone peers complete WireGuard handshakes and can reach `10.8.0.1`.
  - Full-tunnel peer traffic routes out through `eth0` via NAT masquerade with AWS source/destination check remaining enabled.

#### `FR-NET-002`: Host Firewall (`nftables`) and Bind Address Isolation
- **Priority:** Must
- **References:** OVERVIEW §5.2; ADR-0007, ADR-0016
- **Description:** The host must load an `inet selfhost` nftables ruleset at boot with default `drop` policies on `input` and `forward`:
  - `input`: accept `established,related`, `iif lo`, `iif wg0` (all VPN peer traffic), `iif eth0 udp dport 51820`, `iif eth0 tcp dport {22, 25, 80, 443, 465, 587, 993}`, and essential ICMP.
  - `forward`: accept `established,related` and `iif wg0 oif eth0` while coexisting cleanly with Podman/netavark firewall tables.
  - `postrouting`: masquerade `ip saddr 10.8.0.0/24 oif eth0`.
  - Host `sshd` must bind strictly to `ListenAddress 10.8.0.1` (port 22). Forgejo container SSH must bind strictly to `<private-eni-ip>:22`. Blocky (`:53`) and Syncthing (`:8384`, `:22000`) must bind strictly to `10.8.0.1`.
- **Acceptance Criteria:**
  - Connecting to `<EIP>:22` reaches Forgejo's internal SSH server and never reaches host `sshd`.
  - Connecting to `10.8.0.1:22` over WireGuard reaches host `sshd`.
  - `ss -tulnp` on the host confirms `sshd`, Blocky, and Syncthing are bound exclusively to `10.8.0.1`.

#### `FR-NET-003`: Split-Horizon DNS and Ad/Tracker Filtering via Blocky
- **Priority:** Must
- **References:** OVERVIEW §5.3, §6; ADR-0016
- **Description:** Blocky must run on `10.8.0.1:53` (TCP/UDP) with systemd dependencies `Requires=wg-quick@wg0.service` and `After=wg-quick@wg0.service`. Its `customDNS` mapping must resolve every hosted service domain (`mail.<domain>`, `git.<domain>`, `files.<domain>`, `photos.<domain>`, `photos-api.<domain>`, `albums.<domain>`, `ntfy.<domain>`, `rss.<domain>`, `links.<domain>`) to `10.8.0.1`. Upstream resolvers must use DNS-over-HTTPS (Quad9 primary, Cloudflare secondary) with StevenBlack and OISD blocklists enabled.
- **Acceptance Criteria:**
  - `dig @10.8.0.1 git.<domain> +short` returns `10.8.0.1`.
  - `dig @1.1.1.1 git.<domain> +short` returns `<EIP>`.
  - Known ad/tracking domains queried against `10.8.0.1` return `0.0.0.0` or `NXDOMAIN`.

#### `FR-NET-004`: Caddy TLS Termination and VPN-Gated Admin Routing
- **Priority:** Must
- **References:** OVERVIEW §5.4; ADR-0016
- **Description:** Caddy must terminate TLS on `:80` and `:443` for all web hostnames using automated ACME certificates. Routing rules must enforce VPN-only (`remote_ip 10.8.0.0/24`) access for all admin interfaces and sensitive paths, returning HTTP `404` to non-VPN clients:
  - `git.<domain>`: block `/admin*` and `/-/admin*` off-VPN; proxy public repo/web paths to `forgejo:3000`.
  - `mail.<domain>`: allowlist only `/.well-known/*`, `/jmap*`, `/dav/*`, and `/auth/*` off-VPN (plus `/.well-known/caldav` and `/.well-known/carddav` redirects); restrict Stalwart web admin to `10.8.0.0/24`.
  - `files.<domain>`: block `/web/admin*` and `/api/v2/*` off-VPN; allow public share links, WebDAV, and user web client.
  - `links.<domain>`: block `/admin*` (Django admin) off-VPN.
  - `rss.<domain>`, `ntfy.<domain>`, `photos.<domain>`, `albums.<domain>`, `photos-api.<domain>`: proxy to respective internal containers on `selfhosted.network`.
- **Acceptance Criteria:**
  - Off-VPN requests to `https://git.<domain>/-/admin`, `https://mail.<domain>/`, `https://files.<domain>/web/admin`, and `https://links.<domain>/admin/` return HTTP `404`.
  - On-VPN requests (sourced from `10.8.0.0/24` via split-horizon DNS) to those same URLs return HTTP `200` or the application login redirect (`302`/`303`).

---

### 2.4 Application Services (`FR-SVC`)

#### `FR-SVC-001`: Forgejo Git Hosting and Git-Synced Secret Manager Remote
- **Priority:** Must
- **References:** OVERVIEW §6, §6.1, §6.2; ADR-0007, ADR-0013, ADR-0014, ADR-0015
- **Description:** Forgejo (`codeberg.org/forgejo/forgejo:15` LTS) must run with SQLite storage under `/srv/forgejo`, `DISABLE_REGISTRATION=true`, `REQUIRE_SIGNIN_VIEW=true`, `SSH_PORT=22` (published on `<private-eni-ip>:22`), and outbound SMTP notifications via `stalwart:587`. It must host the private ciphertext repository for the user's Git-synced secret manager over public SSH with key-only authentication:
  - Each client device (desktops, Termux on mobile) authenticates with a dedicated per-device SSH key scoped to the secrets repository.
  - The default branch of the secrets repository must have branch protection enabled prohibiting force-pushes and branch deletion.
- **Acceptance Criteria:**
  - Anonymous visitors to `https://git.<domain>` cannot register accounts or browse private repositories.
  - `git clone` / `git push` over `git@git.<domain>:<user>/<secrets-repo>.git` succeeds using a registered device SSH key both on-VPN and off-VPN.
  - `git push --force` to the protected default branch of the secrets repository is rejected by Forgejo.

#### `FR-SVC-002`: Stalwart Mail, Calendar, Contacts, and Amazon SES Relay
- **Priority:** Must
- **References:** OVERVIEW §4.5, §4.6, §6.1, §7; ADR-0002, ADR-0009
- **Description:** Stalwart (`docker.io/stalwartlabs/stalwart:<major>`) must provide SMTP (`:25`), Submission (`:465`, `:587`), IMAPS (`:993`), JMAP, CalDAV, and CardDAV (`:8080` behind Caddy):
  - **Certificates:** Stalwart must obtain TLS certificates for `mail.<domain>` via its built-in ACME client using DNS-01 on Route 53. IAM permissions must restrict `route53:ChangeResourceRecordSets` using `route53:ChangeResourceRecordSetsNormalizedRecordNames = _acme-challenge.*` and `route53:ChangeResourceRecordSetsRecordTypes = TXT`.
  - **Storage:** Message bodies and blobs must be stored in S3 (`<domain>-mail-blobs`), while metadata and search indexes remain in RocksDB on `/srv/stalwart`.
  - **Outbound Relay & DNS:** Outbound mail must relay through Amazon SES (`email-smtp.us-west-2.amazonaws.com:587` with STARTTLS) signed by SES Easy DKIM (without double-signing in Stalwart). `DnsMailConstruct` must provision MX (`10 mail.<domain>`), apex SPF (`v=spf1 include:amazonses.com -all`), `_dmarc` TXT, SES Easy DKIM CNAMEs, `bounce.<domain>` MAIL FROM records, `autoconfig`, and SRV records (`_caldavs._tcp`, `_carddavs._tcp`, `_imaps._tcp`, `_submissions._tcp`).
  - **Internal App Relay:** Forgejo, Ente, and SFTPGo must authenticate to `stalwart:587` over `selfhosted.network` using per-app SMTP credentials.
- **Acceptance Criteria:**
  - Outbound test email to an external recipient passes SPF, DKIM, and DMARC alignment checks.
  - Inbound email from an external provider is delivered and readable over JMAP and IMAPS (`:993`).
  - CalDAV and CardDAV clients discover endpoints via `/.well-known/` or SRV records and sync events/contacts.

#### `FR-SVC-003`: SFTPGo Cloud Drive on S3
- **Priority:** Must
- **References:** OVERVIEW §6, §6.1
- **Description:** SFTPGo (`docker.io/drakkan/sftpgo:<v2.x>`) must serve `files.<domain>` backed by `<domain>-cloud-drive` using empty static S3 credentials so the AWS SDK authenticates via the EC2 instance profile (IMDSv2 hop limit 2). It must expose WebDAV, the user web client, and expiring share links publicly while restricting `/web/admin*` and `/api/v2/*` to VPN peers.
- **Acceptance Criteria:**
  - Uploading a file via WebDAV or the SFTPGo web client creates the corresponding object in `s3://<domain>-cloud-drive`.
  - Generating an expiring share link allows unauthenticated download until expiration.

#### `FR-SVC-004`: Ente End-to-End Encrypted Photos on S3
- **Priority:** Must
- **References:** OVERVIEW §6, §6.1; ADR-0003, ADR-0012
- **Description:** Ente must run as three containers on `selfhosted.network`:
  1. `postgres:16-alpine` storing metadata in `/srv/ente/postgres`.
  2. `ente-museum` (`ghcr.io/ente-io/server:<pinned>`) serving `photos-api.<domain>`.
  3. `ente-web` (`ghcr.io/ente-io/web:<pinned>`) serving `photos.<domain>` and `albums.<domain>`.
  `museum.yaml` must reference secrets rendered from SSM (`key.encryption`, `key.hash`, `jwt.secret`, Postgres password, SMTP credentials) and target `<domain>-ente-photos`. S3 authentication must first use the EC2 instance profile, falling back to a scoped IAM user (`ente-s3`) if `museum` requires static credentials.
- **Acceptance Criteria:**
  - Desktop web and mobile Ente Photos app authenticate against `https://photos-api.<domain>` and upload encrypted photos to `<domain>-ente-photos` (which then replicate to `<domain>-ente-photos-replica` in `us-east-2`).
  - Publicly shared album links open on `https://albums.<domain>`.

#### `FR-SVC-005`: ntfy Push Notification Server and UnifiedPush Distributor
- **Priority:** Must
- **References:** OVERVIEW §6, §6.1, §12, §13.2
- **Description:** ntfy (`docker.io/binwiederhier/ntfy:<v2.x>`) must serve `ntfy.<domain>` with SQLite auth/cache storage in `/srv/ntfy`, configured with `auth-default-access: deny-all`, an anonymous write-only rule `everyone:up*:write-only` for UnifiedPush topics, and a `server` token granting write access to the `alerts` topic for backup and systemd failure alerts.
- **Acceptance Criteria:**
  - Unauthenticated reads or writes to arbitrary topics are rejected (`HTTP 401`/`403`).
  - Unauthenticated `POST` to `/up1234567890` succeeds for UnifiedPush delivery.
  - Authenticated `POST` to `/alerts` using the `server` token delivers a push notification to subscribed clients.

#### `FR-SVC-006`: FreshRSS and Linkding
- **Priority:** Must
- **References:** OVERVIEW §6, §13
- **Description:**
  - FreshRSS (`docker.io/freshrss/freshrss:<1.x>`) must serve `rss.<domain>` with SQLite storage under `/srv/freshrss` and the Google Reader API enabled.
  - Linkding (`docker.io/sissbruecker/linkding:<1.x>`) must serve `links.<domain>` with SQLite storage under `/srv/linkding` and `/admin*` gated to VPN peers via Caddy.
- **Acceptance Criteria:**
  - An RSS reader client authenticates against `https://rss.<domain>/api/greader.php` and syncs feeds.
  - Bookmarks saved in `https://links.<domain>` persist in `/srv/linkding` SQLite database.

#### `FR-SVC-007`: Syncthing VPN-Only Device Sync
- **Priority:** Must
- **References:** OVERVIEW §6, §6.1, §13.2
- **Description:** Syncthing (`docker.io/syncthing/syncthing:<1.x>`) must bind its web GUI to `10.8.0.1:8384` and its sync engine to `10.8.0.1:22000`, storing state in `/srv/syncthing`. Global discovery, relay servers, and NAT-PMP must be disabled, and its systemd unit must declare `Requires=wg-quick@wg0.service` and `After=wg-quick@wg0.service`.
- **Acceptance Criteria:**
  - Syncthing makes zero outbound connections to public Syncthing relay or discovery servers.
  - Peers connected over WireGuard sync folders using static peer address `tcp://10.8.0.1:22000`.

#### `FR-SVC-008`: Desktop Amazon Bedrock Integration
- **Priority:** Must
- **References:** OVERVIEW §4.5, §8.3, §14; ADR-0004
- **Description:** AI coding harnesses on the desktop must authenticate directly to Amazon Bedrock using short-lived AWS IAM Identity Center credentials (`aws sso login --profile bedrock`). The `BedrockInvoke` permission set must grant `bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream`, `bedrock:Converse`, and `bedrock:ConverseStream` on target cross-region inference-profile ARNs and underlying foundation-model ARNs in `bedrockRegions`. The EC2 instance role (`EC2-SelfHosted-Role`) must have zero Bedrock permissions.
- **Acceptance Criteria:**
  - Desktop CLI can invoke configured Bedrock inference profiles using the SSO profile.
  - `EC2-SelfHosted-Role` IAM policy contains no `bedrock:*` statements.

---

## 3. Non-Functional, Security, and Operational Requirements

### 3.1 Security and Credential Hygiene (`NFR-SEC`)

#### `NFR-SEC-001`: Zero Plaintext Secrets in Repository and Config Bundle
- **Priority:** Must
- **References:** OVERVIEW §8.1, §8.2
- **Description:** No secret, private key, password, or token may appear in CDK source code, `host/` templates, or Git history. All secrets must be seeded once into AWS SSM Parameter Store as `SecureString` parameters under `/selfhost/*` via `scripts/seed-secrets.sh`, and rendered at boot by `bootstrap.sh` into `/etc/selfhost/secrets/` with permissions `0600` (`root:root`).
- **Acceptance Criteria:**
  - Secret scanning across the Git worktree finds zero private keys or credentials.
  - Every file under `/etc/selfhost/secrets/` on the host has mode `0600` and owner `root:root`.

#### `NFR-SEC-002`: IAM Explicit Deny Against Bucket and Version Destruction
- **Priority:** Must
- **References:** OVERVIEW §4.5, §10.2
- **Description:** `EC2-SelfHosted-Role` must include an explicit `Deny` policy statement for `s3:DeleteObjectVersion`, `s3:PutBucketVersioning`, `s3:PutLifecycleConfiguration`, `s3:PutBucketPolicy`, and `s3:DeleteBucket` across all four primary buckets (`cloud-drive`, `ente-photos`, `mail-blobs`, `ec2-backups`), ensuring a compromised host cannot permanently purge versioned backups, drive files, mail blobs, or photos.
- **Acceptance Criteria:**
  - Attempting `aws s3api delete-object --bucket <domain>-ec2-backups --key <k> --version-id <v>` from the EC2 instance fails with an explicit deny error.

#### `NFR-SEC-003`: Declarative Podman Quadlet Hardening
- **Priority:** Must
- **References:** OVERVIEW §2 (P3, P7), §6
- **Description:** Every container service must be defined as a rootful Podman 4.9 systemd Quadlet (`.container` / `.network` units only) using fully-qualified, major-stream-pinned image names (e.g., `codeberg.org/forgejo/forgejo:15`). Each `.container` unit must set:
  - `NoNewPrivileges=true`
  - `DropCapability=ALL` (adding back only explicitly required capabilities via `AddCapability=`)
  - `ReadOnly=true` where supported by the container image
  - `AutoUpdate=registry`
  - `PodmanArgs=--memory=<budget>`
  - Volume mounts without SELinux `:Z` relabel flags (Ubuntu 24.04 uses AppArmor)
- **Acceptance Criteria:**
  - `podman inspect` on each running container confirms memory limits, `NoNewPrivileges`, and dropped capabilities match the specification in OVERVIEW §6.

---

### 3.2 Resource Budget and Capacity (`NFR-RES`)

#### `NFR-RES-001`: 4 GiB Memory Footprint and Swap Safety Net
- **Priority:** Must
- **References:** OVERVIEW §2 (P8), §6, §15.1
- **Description:** Container memory caps must sum to approximately 2.3 GiB (`caddy` 64M, `stalwart` 384M, `forgejo` 384M, `sftpgo` 128M, `ente-museum` 192M, `ente-web` 96M, `postgres` 256M, `ntfy` 48M, `freshrss` 128M, `linkding` 192M, `syncthing` 192M, `blocky` 160M), leaving ~1.3 GiB for page cache and burst alongside ~350 MB for the OS. `bootstrap.sh` must configure a 2 GiB swapfile (or zram) and a weekly `podman image prune` timer to keep the 20 GB root volume clean.
- **Acceptance Criteria:**
  - `free -m` on the running host shows 2 GiB of active swap and at least 800 MB of available memory under steady-state load with all 12 containers running.

---

### 3.3 Backup and Disaster Recovery (`NFR-BKP`)

#### `NFR-BKP-001`: Nightly Application-Consistent Restic Backup to S3
- **Priority:** Must
- **References:** OVERVIEW §10.1, §10.2, §10.3
- **Description:** `restic-backup.timer` (`OnCalendar=*-*-* 03:15:00 UTC`, `Persistent=true`) must run `/usr/local/sbin/backup-to-s3.sh` to:
  1. Create application-consistent dumps in `/srv/_dumps` (`sqlite3 .backup` for Forgejo, ntfy, FreshRSS, Linkding, and SFTPGo; `podman exec postgres pg_dumpall | zstd`; Stalwart index export) and `fsync`.
  2. Run `restic backup /srv /etc/wireguard /etc/containers/systemd /etc/selfhost --exclude-file=/etc/restic/excludes` (excluding live SQLite/RocksDB/Postgres data files) to `s3:https://s3.us-west-2.amazonaws.com/<domain>-ec2-backups`.
  3. Enforce retention with `restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune`.
  4. Execute `restic check --read-data-subset=5%` weekly.
  5. Publish CloudWatch custom metric `SelfHost/BackupSuccess = 1` and send a low-priority ntfy notification to `/alerts` on success, or a high-priority ntfy notification on failure.
- **Acceptance Criteria:**
  - Manual invocation of `/usr/local/sbin/backup-to-s3.sh` completes with exit code `0`, creates a verified snapshot in `restic snapshots`, and publishes the `SelfHost/BackupSuccess` datapoint.

#### `NFR-BKP-002`: RPO / RTO Targets and Bare-Metal Restore Fidelity
- **Priority:** Must
- **References:** OVERVIEW §1.4, §10.1, §10.4
- **Description:** The system must achieve an RPO of <= 24 hours for EBS-resident data, an RPO of ~0 (with 30-day version rollback) for S3-resident data, and an RTO of <= 2 hours for a full bare-metal restore onto a fresh EC2 instance. Because WireGuard keys and the Elastic IP are preserved in SSM and CDK respectively, restoring onto a replacement instance must require zero configuration changes on desktop or mobile clients.
- **Acceptance Criteria:**
  - A full restore drill onto a fresh instance completes within 2 hours, and existing WireGuard peers, Git remotes, mail clients, and Ente apps reconnect without client-side edits.

---

### 3.4 Patching, Monitoring, and Cost Control (`NFR-OPS`)

#### `NFR-OPS-001`: Controlled Automated Patching
- **Priority:** Must
- **References:** OVERVIEW §11
- **Description:**
  - Host OS packages must update automatically via `unattended-upgrades` (Ubuntu security pocket) with automatic reboots restricted to `04:30 UTC` when required.
  - Container images must update daily within their pinned major/minor streams via `podman-auto-update.timer` with automatic rollback on unit startup failure.
- **Acceptance Criteria:**
  - `unattended-upgrades` configuration sets `Automatic-Reboot "true"` and `Automatic-Reboot-Time "04:30"`.
  - `systemctl is-enabled podman-auto-update.timer` returns `enabled`.

#### `NFR-OPS-002`: Host and Application Monitoring & Alerting
- **Priority:** Must
- **References:** OVERVIEW §4.7, §12
- **Description:**
  - `MonitoringConstruct` must create an SNS alert topic subscribed by `alertEmail` and CloudWatch alarms for:
    1. `StatusCheckFailed_System` (triggers EC2 `recover` action + SNS)
    2. `StatusCheckFailed_Instance` (triggers SNS)
    3. `CPUSurplusCreditsCharged` (triggers SNS)
    4. `SelfHost/BackupSuccess` missing data for > 26 hours (triggers SNS)
  - `MonitoringConstruct` must configure an Amazon Data Lifecycle Manager (DLM) policy snapshotting the `/srv` EBS data volume daily and retaining 7 snapshots.
  - Host systemd units must wire `OnFailure=notify-ntfy@%n.service`, alongside host timers checking `/srv` and `/` disk usage (> 75% threshold) and TLS certificate expiration (< 14 days for Caddy and Stalwart).
- **Acceptance Criteria:**
  - All four CloudWatch alarms exist in `OK` state after initial backup completion.
  - Stopping or failing a monitored systemd unit triggers an alert message to ntfy `/alerts`.

#### `NFR-OPS-003`: Cost and Egress Budgets
- **Priority:** Must
- **References:** OVERVIEW §4.7, §14, §15.2
- **Description:** `BudgetsConstruct` must provision three AWS Budgets alerting `alertEmail`:
  1. Monthly total cost budget (alerts at 80% actual and 100% forecasted spend against the ~$50/month baseline).
  2. Monthly data-transfer-out usage budget (alerts at 70 GB and 90 GB of the 100 GB/month free tier).
  3. Dedicated Amazon Bedrock cost budget tracking desktop AI inference spend.
- **Acceptance Criteria:**
  - Synthesized CloudFormation template includes the `AWS::Budgets::Budget` resources with configured notification thresholds.

---

## 4. Requirements Traceability Matrix

| Req ID | Summary | Overview Section | ADR | Verification Method |
|---|---|---|---|---|
| `FR-INFRA-001` | Multi-stack CDK (`us-west-2` + `us-east-2`) | §4, §16 | ADR-0010, ADR-0012 | `cdk synth` / `cdk deploy --all` |
| `FR-INFRA-002` | Single-AZ NAT-less IPv4 VPC + S3 Endpoint | §4.1 | ADR-0006 | CDK unit test + VPC route check |
| `FR-INFRA-003` | Retained EIP + 8-port Security Group | §4.1, §4.2 | ADR-0006, ADR-0007 | `scripts/verify.sh` (`nmap`) |
| `FR-INFRA-004` | `t4g.medium`, IMDSv2 hop=2, 20G+40G EBS | §4.3 | ADR-0005, ADR-0008 | `scripts/verify.sh` (IMDS + mount check) |
| `FR-INFRA-005` | `host/` S3 asset bundle + UserData loader | §4.3, §17.2 | — | Bootstrap idempotency test |
| `FR-STORAGE-001` | Four versioned primary S3 buckets | §4.4, §9 | ADR-0009 | CDK unit test + `aws s3api` checks |
| `FR-STORAGE-002` | CORS on `<domain>-ente-photos` | §4.4 | — | `curl -X OPTIONS` preflight check |
| `FR-STORAGE-003` | Cross-region photo replication to `us-east-2` | §4.4, §9 | ADR-0012 | Upload replication & delete-marker test |
| `FR-NET-001` | WireGuard `10.8.0.0/24` + split/full profiles | §5.1 | ADR-0001 | `wg show` + peer ping check |
| `FR-NET-002` | `nftables` firewall + `10.8.0.1` bind isolation | §5.2 | ADR-0007, ADR-0016 | `nmap` + `ss -tulnp` + SSH banner check |
| `FR-NET-003` | Split-horizon DNS & filtering on Blocky | §5.3, §6 | ADR-0016 | `dig @10.8.0.1` vs `dig @1.1.1.1` |
| `FR-NET-004` | Caddy TLS & VPN-gated admin paths | §5.4 | ADR-0016 | Off-VPN vs On-VPN HTTP status check |
| `FR-SVC-001` | Forgejo LTS + Git-synced secret manager repo | §6.1, §6.2 | ADR-0007, ADR-0013..0015 | SSH clone/push + force-push rejection |
| `FR-SVC-002` | Stalwart mail/DAV + Route 53 DNS-01 + SES | §4.6, §6.1, §7 | ADR-0002, ADR-0009 | External mail SPF/DKIM/DMARC + JMAP/DAV |
| `FR-SVC-003` | SFTPGo on S3 via IMDSv2 | §6, §6.1 | — | WebDAV upload + S3 object check |
| `FR-SVC-004` | Ente (`museum`, `web`, `postgres`) on S3 | §6, §6.1 | ADR-0003, ADR-0012 | Photo upload + public album link check |
| `FR-SVC-005` | ntfy + UnifiedPush ACL + `alerts` topic | §6, §6.1 | — | Anonymous `/up*` POST + `/alerts` POST |
| `FR-SVC-006` | FreshRSS (GReader API) + Linkding | §6, §13 | — | GReader API auth + bookmark creation |
| `FR-SVC-007` | Syncthing VPN-only static sync | §6, §6.1 | — | Port bind check + peer folder sync |
| `FR-SVC-008` | Desktop Bedrock via IAM Identity Center | §4.5, §14 | ADR-0004 | `aws bedrock` call via desktop SSO |
| `NFR-SEC-001` | Zero secrets in Git; SSM `/selfhost/*` `0600` | §8.1, §8.2 | — | Repo secret scan + `/etc/selfhost/secrets` stat |
| `NFR-SEC-002` | Explicit IAM deny on S3 version deletion | §4.5, §10.2 | — | `delete-object --version-id` denial test |
| `NFR-SEC-003` | Hardened rootful Podman Quadlets | §2, §6 | — | `podman inspect` verification |
| `NFR-RES-001` | 2.3 GB container cap sum + 2 GB swap | §6, §15.1 | — | `podman stats` + `free -m` check |
| `NFR-BKP-001` | Nightly consistent dumps + restic to S3 | §10.2, §10.3 | — | `backup-to-s3.sh` run + `restic snapshots` |
| `NFR-BKP-002` | RPO 24h / RTO <= 2h bare-metal restore | §10.1, §10.4 | — | Quarterly bare-metal restore drill |
| `NFR-OPS-001` | `unattended-upgrades` + `podman-auto-update` | §11 | — | Timer and apt config check |
| `NFR-OPS-002` | CloudWatch alarms, DLM snapshots, ntfy timers | §4.7, §12 | — | Alarm state + `OnFailure` trigger check |
| `NFR-OPS-003` | Total cost, egress, and Bedrock budgets | §4.7, §15.2 | — | CDK budget assertion |
