# Implementation Task Plan

- **Project:** `selfhost-gateway`
- **Status:** Ready for Phase 1 Implementation
- **References:** [`OVERVIEW.md`](../OVERVIEW.md), [`specs/requirements.md`](./requirements.md), [`specs/design.md`](./design.md), [`specs/adr/README.md`](./adr/README.md)

---

## Phase Overview and Dependency Graph

```mermaid
flowchart LR
    P0["Phase 0: Architecture & ADRs (Done)"] --> P1["Phase 1: CDK Core, Host Bootstrap, VPN, DNS, Caddy, Forgejo, ntfy"]
    P1 --> P2["Phase 2: Stalwart Mail/DAV, SES Relay & DNS Auth"]
    P1 --> P3["Phase 3: SFTPGo, FreshRSS, Linkding, Syncthing"]
    P2 --> P4["Phase 4: Ente Photos (Postgres, museum, web) on S3"]
    P3 --> P4
    P4 --> P5["Phase 5: Restic Backups, Monitoring, Runbooks & Verification"]
```

| Phase | Milestone | Key Deliverables |
|---|---|---|
| **Phase 0** | Architecture & Decisions *(Completed)* | `OVERVIEW.md`, `specs/adr/0001-*.md` to `0016-*.md`, `specs/requirements.md`, `specs/design.md` |
| **Phase 1** | CDK Foundation, Host Bootstrap & Core Plane | `cdk/` multi-stack app, `scripts/gen-wireguard.sh`, `scripts/seed-secrets.sh`, `host/bootstrap.sh`, `nftables`, WireGuard, Blocky, Caddy, Forgejo (secrets repo sync), ntfy |
| **Phase 2** | Mail, Calendar & Contacts | `DnsMailConstruct` (SES Easy DKIM, MAIL FROM, SRV, SPF/DMARC), Stalwart Quadlet & config (Route 53 DNS-01 ACME, S3 `mail-blobs`, SES `:587` relay), internal app SMTP |
| **Phase 3** | Cloud Drive, Reader, Bookmarks & Sync | SFTPGo on S3 (`cloud-drive` via IMDSv2), FreshRSS (GReader API), Linkding, VPN-bound Syncthing |
| **Phase 4** | End-to-End Encrypted Photos (Ente) | `postgres`, `ente-museum`, `ente-web` Quadlets & `museum.yaml.tmpl`, S3 instance-profile auth test (ADR-0003), cross-region replication verification (`us-east-2`) |
| **Phase 5** | Backups, Operations, Client Docs & Verification | `backup-to-s3.sh`, `restic-backup.timer`, health timers (`notify-ntfy@`, `disk-check`, `cert-check`, `podman-prune`), `clients/`, `docs/runbooks/`, `scripts/verify.sh` |

---

## Phase 0: Architecture Decisions and Specifications (Completed)

- [x] **T0.1:** Settle architectural decisions D1 through D14 (`OVERVIEW.md §18`).
- [x] **T0.2:** Author Architecture Decision Records ADR-0001 through ADR-0016 (`specs/adr/`).
- [x] **T0.3:** Author System Requirements Specification (`specs/requirements.md`).
- [x] **T0.4:** Author System Design Specification (`specs/design.md`).

---

## Phase 1: CDK Infrastructure, Host Bootstrap, VPN, Split-Horizon DNS, Caddy, Forgejo, and ntfy

### 1.1 CDK Project Scaffolding and Multi-Stack Core

- [ ] **T1.1: Initialize CDK TypeScript Project and Typed Configuration**
  - **Files:** `cdk/package.json`, `cdk/tsconfig.json`, `cdk/cdk.json`, `cdk/config.example.json`, `cdk/lib/props.ts`, `.gitignore`
  - **Traces:** `FR-INFRA-001`, `NFR-SEC-001`; SDS §2.1
  - **Work:**
    - Initialize `cdk/` with `aws-cdk-lib`, `constructs`, `typescript`, `jest`, and `ts-jest`.
    - Define `SelfhostConfig` and `VpnPeerConfig` in `cdk/lib/props.ts` with runtime validation for required fields (`accountId`, `domainName`, `awsRegion: "us-west-2"`, `sesRegion: "us-west-2"`, `replicaRegion: "us-east-2"`, `alertEmail`, `bedrockRegions`, `vpnPeers`).
    - Add `.gitignore` rules excluding `cdk/config.json`, `cdk/cdk.out/`, `node_modules/`, `.secrets/`, and rendered client WireGuard keys (`clients/**/*.conf`).
  - **Verification:** `cd cdk && npm test` and `npx tsc --noEmit`.

- [ ] **T1.2: Implement `NetworkingConstruct` (Single-AZ VPC, S3 Endpoint, EIP, Security Group)**
  - **Files:** `cdk/lib/constructs/networking.ts`
  - **Traces:** `FR-INFRA-002`, `FR-INFRA-003`; SDS §2.3; ADR-0006, ADR-0007
  - **Work:**
    - Provision `/24` IPv4-only VPC (`maxAzs: 1`, `natGateways: 0`, one public subnet).
    - Attach S3 Gateway VPC Endpoint to the public route table.
    - Create `CfnEIP` with `RemovalPolicy.RETAIN`.
    - Create public edge Security Group allowing only TCP `22, 25, 80, 443, 465, 587, 993` and UDP `51820` from `0.0.0.0/0` (zero IPv6 rules).
  - **Verification:** CDK assertion test confirming 0 NAT gateways, 1 S3 Gateway Endpoint, retained EIP, and exact 8 ingress rules.

- [ ] **T1.3: Implement `ReplicaStack` and `StorageConstruct` (5 S3 Buckets + Cross-Region Replication)**
  - **Files:** `cdk/lib/replica-stack.ts`, `cdk/lib/constructs/storage.ts`
  - **Traces:** `FR-STORAGE-001`, `FR-STORAGE-002`, `FR-STORAGE-003`; SDS §2.4; ADR-0009, ADR-0012
  - **Work:**
    - Create `ReplicaStack` (`us-east-2`) owning `<domain>-ente-photos-replica` (versioned, `S3_MANAGED`, `BLOCK_ALL`, `enforceSSL: true`, `RETAIN`, 90-day noncurrent expiration).
    - Create `StorageConstruct` (`us-west-2`) owning `<domain>-cloud-drive`, `<domain>-ente-photos`, `<domain>-mail-blobs`, and `<domain>-ec2-backups` (versioned, `S3_MANAGED`, `BLOCK_ALL`, `enforceSSL: true`, `RETAIN`, 30-day noncurrent expiration, 7-day incomplete multipart abort, no Glacier transition on backups).
    - Configure CORS on `<domain>-ente-photos` for `https://photos.<domain>` and `https://albums.<domain>` exposing `ETag`.
    - Configure S3 Cross-Region Replication on `<domain>-ente-photos` using an `s3.amazonaws.com` service role with `DeleteMarkerReplication: Disabled`.
  - **Verification:** CDK assertion test verifying bucket encryption, versioning, lifecycle rules, CORS, and replication configuration with delete-marker replication disabled.

- [ ] **T1.4: Implement `SecretsConstruct` and `ConfigBundleConstruct`**
  - **Files:** `cdk/lib/constructs/secrets.ts`, `cdk/lib/constructs/config-bundle.ts`
  - **Traces:** `FR-INFRA-005`, `NFR-SEC-001`; SDS §2.5, §2.6; ADR-0002, ADR-0003, ADR-0009
  - **Work:**
    - Define SSM parameter path constants under `/selfhost/*` and provision the scoped `ses-smtp-relay` IAM user (`ses:SendRawEmail` on the domain identity) plus optional feature-flagged fallback users (`ente-s3`, `stalwart-acme`, `stalwart-s3`).
    - Package `host/` as an `s3_assets.Asset` in `ConfigBundleConstruct` and grant read permissions to the EC2 instance role.
  - **Verification:** CDK assertion test verifying `ses-smtp-relay` IAM policy and S3 asset bundling.

- [ ] **T1.5: Implement `ComputeConstruct` (`t4g.medium`, IAM Role with Explicit Deny, `/srv` Volume, UserData)**
  - **Files:** `cdk/lib/constructs/compute.ts`
  - **Traces:** `FR-INFRA-004`, `FR-INFRA-005`, `FR-SVC-008`, `NFR-SEC-002`; SDS §2.7; ADR-0002, ADR-0004, ADR-0005, ADR-0008
  - **Work:**
    - Build `EC2-SelfHosted-Role` with `AmazonSSMManagedInstanceCore`, R/W access to the 4 primary buckets, explicit `Deny` on `s3:DeleteObjectVersion`, `PutBucketVersioning`, `PutLifecycleConfiguration`, `PutBucketPolicy`, and `DeleteBucket`, read access to `/selfhost/*` SSM parameters, condition-scoped Route 53 `_acme-challenge.*` TXT permissions, and `SelfHost` CloudWatch metric permission (zero Bedrock permissions).
    - Configure `LaunchTemplate` (`t4g.medium`, Ubuntu 24.04 ARM64 SSM AMI, `requireImdsv2: true`, `httpPutResponseHopLimit: 2`, `creditSpecification: UNLIMITED`, 20 GB gp3 encrypted root volume).
    - Provision retained 40 GB gp3 encrypted `/srv` data volume (`DlmSnapshot: daily`) attached at `/dev/sdf` and associate the retained Elastic IP.
    - Embed the `< 2 KB` UserData loader script that downloads the `host/` S3 asset and runs `/opt/selfhost/host/bootstrap.sh`.
  - **Verification:** CDK assertion test checking IMDSv2 `HttpPutResponseHopLimit: 2`, `CreditSpecification: unlimited`, explicit S3 `Deny` statement, absence of `bedrock:*` permissions, and 40 GB retained EBS volume.

- [ ] **T1.6: Implement `MonitoringConstruct`, `BudgetsConstruct`, and Stack Wiring**
  - **Files:** `cdk/lib/constructs/monitoring.ts`, `cdk/lib/constructs/budgets.ts`, `cdk/lib/selfhost-stack.ts`, `cdk/bin/app.ts`, `cdk/test/selfhost-stack.test.ts`
  - **Traces:** `NFR-OPS-002`, `NFR-OPS-003`; SDS §2.2, §2.9, §2.10
  - **Work:**
    - Implement `MonitoringConstruct`: SNS alert topic, 4 CloudWatch alarms (`StatusCheckFailed_System` with EC2 recover action, `StatusCheckFailed_Instance`, `CPUSurplusCreditsCharged`, `SelfHost/BackupSuccess` missing data > 26 h), and DLM daily snapshot lifecycle policy (retain 7).
    - Implement `BudgetsConstruct`: monthly total cost budget (`80%` actual, `100%` forecast), monthly 100 GB data-transfer-out usage budget (`70 GB` and `90 GB`), and monthly Bedrock cost budget.
    - Wire `SelfhostStack` and `ReplicaStack` in `cdk/bin/app.ts` and write comprehensive Jest unit tests in `cdk/test/selfhost-stack.test.ts`.
  - **Verification:** `cd cdk && npm test && npx cdk synth`.

### 1.2 Key Generation, Secret Seeding, and Host Bootstrap Core

- [ ] **T1.7: Implement WireGuard Key Generator and Secret Seeding Scripts**
  - **Files:** `scripts/gen-wireguard.sh`, `scripts/seed-secrets.sh`
  - **Traces:** `FR-NET-001`, `NFR-SEC-001`; SDS §2.5, §5.3; ADR-0001
  - **Work:**
    - Write `scripts/gen-wireguard.sh` to generate server (`10.8.0.1`), phone (`10.8.0.2`), desktop (`10.8.0.3`), and spare (`10.8.0.4`) keypairs once and render client profiles (`wg-split.conf`, `wg-full.conf`, `wg-phone.conf`, `wg-spare.conf`).
    - Write `scripts/seed-secrets.sh` to generate and upload all `/selfhost/*` `SecureString` parameters to AWS SSM Parameter Store without overwriting existing values unless `--force` is passed.
  - **Verification:** `bash -n scripts/gen-wireguard.sh scripts/seed-secrets.sh` and dry-run test.

- [ ] **T1.8: Implement Host OS Hardening, `nftables`, Sysctl, SSH Drop-in, and `bootstrap.sh`**
  - **Files:** `host/bootstrap.sh`, `host/nftables/selfhost.nft`, `host/sysctl/99-selfhost.conf`, `host/ssh/sshd_config.d/10-selfhost.conf`, `host/wireguard/wg0.conf.tmpl`
  - **Traces:** `FR-INFRA-004`, `FR-INFRA-005`, `FR-NET-001`, `FR-NET-002`, `NFR-RES-001`, `NFR-OPS-001`; SDS §3.1, §3.2, §3.3; ADR-0007, ADR-0008
  - **Work:**
    - Author `host/sysctl/99-selfhost.conf` (`net.ipv4.ip_forward=1`, `vm.swappiness=10`).
    - Author `host/ssh/sshd_config.d/10-selfhost.conf` (`ListenAddress 10.8.0.1`, key-only auth, no root login) and logic in `bootstrap.sh` to disable Ubuntu 24.04 `ssh.socket` and order `ssh.service` after `wg-quick@wg0.service`.
    - Author `host/nftables/selfhost.nft` (`table inet selfhost` with input/forward drop policy, `wg0` trust, public port allowlist with port 22 connection rate limiting, and `10.8.0.0/24` masquerade).
    - Author `host/wireguard/wg0.conf.tmpl`.
    - Author idempotent 9-stage `host/bootstrap.sh` (packages, format-if-empty `/srv` mount, 2 GiB `/swapfile`, directory creation, SSM secret rendering to `0600 /etc/selfhost/secrets/*`, WireGuard bring-up, `sshd` rebind, `nftables` load, Quadlet reload, `unattended-upgrades` 04:30 UTC reboot config).
  - **Verification:** `bash -n host/bootstrap.sh` and `nft -c -f host/nftables/selfhost.nft` (where `nft` is available).

### 1.3 Phase 1 Services: Blocky, Caddy, Forgejo, and ntfy

- [ ] **T1.9: Implement Podman Network, Blocky Quadlet, and Caddy Quadlet**
  - **Files:** `host/quadlets/selfhosted.network`, `host/quadlets/blocky.container`, `host/config/blocky/config.yml.tmpl`, `host/quadlets/caddy.container`, `host/config/caddy/Caddyfile.tmpl`
  - **Traces:** `FR-NET-003`, `FR-NET-004`, `NFR-SEC-003`; SDS §4.1, §4.2, §4.3; ADR-0016
  - **Work:**
    - Define `selfhosted.network` (`10.89.0.0/24`).
    - Define `blocky.container` bound to `10.8.0.1:53` ordered after `wg-quick@wg0.service` and `config.yml.tmpl` mapping all 9 service hostnames to `10.8.0.1` with Quad9/Cloudflare DoH upstreams and StevenBlack/OISD blocklists.
    - Define `caddy.container` and `Caddyfile.tmpl` enforcing VPN-only (`remote_ip 10.8.0.0/24`) access on admin paths and returning `404` off-VPN.
  - **Verification:** Validate Quadlet keys and Caddyfile syntax.

- [ ] **T1.10: Implement Forgejo LTS and ntfy Quadlets and Configs**
  - **Files:** `host/quadlets/forgejo.container`, `host/config/forgejo/app.ini.tmpl`, `host/quadlets/ntfy.container`, `host/config/ntfy/server.yml.tmpl`
  - **Traces:** `FR-SVC-001`, `FR-SVC-005`, `NFR-SEC-003`; SDS §4.4, §4.5; ADR-0007, ADR-0014, ADR-0015
  - **Work:**
    - Define `forgejo.container` (`codeberg.org/forgejo/forgejo:15`, `--memory=384m`, `PublishPort=${PRIVATE_IP}:22:22/tcp`) and `app.ini.tmpl` (`DISABLE_REGISTRATION=true`, `REQUIRE_SIGNIN_VIEW=true`, `SSH_PORT=22`, SQLite `/data/gitea/forgejo.db`).
    - Define `ntfy.container` (`docker.io/binwiederhier/ntfy:v2.11`, `--memory=48m`, `ReadOnly=true`) and `server.yml.tmpl` (`auth-default-access: deny-all`, `everyone:up*:write-only`).
  - **Verification:** Phase 1 gate check: WireGuard peer connects, `dig @10.8.0.1 git.<domain>` returns `10.8.0.1`, Forgejo SSH responds on port 22, host SSH responds only on `10.8.0.1:22`, and ntfy delivers a push notification.

---

## Phase 2: Stalwart Mail, Calendar, Contacts, and Amazon SES Integration

- [ ] **T2.1: Implement `DnsMailConstruct` (Route 53 Records + SES EmailIdentity)**
  - **Files:** `cdk/lib/constructs/dns-mail.ts`, `cdk/lib/selfhost-stack.ts`, `cdk/test/selfhost-stack.test.ts`
  - **Traces:** `FR-SVC-002`; SDS §2.8; ADR-0002, ADR-0010
  - **Work:**
    - Add `DnsMailConstruct` to look up the public hosted zone and create `A` records (`mail`, `git`, `files`, `photos`, `photos-api`, `albums`, `ntfy`, `rss`, `links`, `autoconfig`), apex `MX` (`10 mail.<domain>`), apex SPF `TXT`, `_dmarc` `TXT`, and CalDAV/CardDAV/IMAPS/Submission `SRV` records.
    - Configure `ses.EmailIdentity` for `<domain>` with `mailFromDomain: bounce.<domain>` and Easy DKIM CNAME publishing.
  - **Verification:** `cd cdk && npm test` asserting all Route 53 record sets and SES identity resources.

- [ ] **T2.2: Implement Stalwart Quadlet and Configuration Template**
  - **Files:** `host/quadlets/stalwart.container`, `host/config/stalwart/config.toml.tmpl`, `host/bootstrap.sh`
  - **Traces:** `FR-SVC-002`, `NFR-SEC-003`; SDS §4.6; ADR-0002, ADR-0009
  - **Work:**
    - Define `stalwart.container` (`docker.io/stalwartlabs/stalwart:v0.11`, `--memory=384m`, publishing `:25`, `:465`, `:587`, `:993` and internal `:8080`).
    - Author `host/config/stalwart/config.toml.tmpl` configuring RocksDB index storage on `/opt/stalwart-mail/data`, S3 blob store in `<domain>-mail-blobs`, Route 53 DNS-01 ACME for `mail.<domain>`, outbound relay to `email-smtp.${SES_REGION}.amazonaws.com:587` (with Easy DKIM signing handled by SES), and internal app submission accounts (`forgejo@`, `ente@`, `sftpgo@`).
  - **Verification:** Phase 2 gate check: Stalwart obtains its Route 53 DNS-01 certificate, outbound test email passes SPF/DKIM/DMARC, inbound email lands in S3 `mail-blobs`, and JMAP/CalDAV/CardDAV discovery succeeds.

---

## Phase 3: SFTPGo Cloud Drive, FreshRSS, Linkding, and Syncthing

- [ ] **T3.1: Implement SFTPGo Quadlet and S3 Instance-Profile Configuration**
  - **Files:** `host/quadlets/sftpgo.container`, `host/config/sftpgo/sftpgo.json.tmpl`
  - **Traces:** `FR-SVC-003`, `NFR-SEC-003`; SDS §4.7
  - **Work:**
    - Define `sftpgo.container` (`docker.io/drakkan/sftpgo:v2.6`, `--memory=128m`, `Network=selfhosted.network`).
    - Configure `sftpgo.json.tmpl` with SQLite metadata in `/srv/sftpgo`, WebDAV enabled, SMTP via `stalwart:587`, and default S3 storage targeting `<domain>-cloud-drive` in `us-west-2` using the EC2 instance profile (IMDSv2 hop limit 2).
  - **Verification:** Verify `/web/admin` is 404 off-VPN and accessible on-VPN, and WebDAV uploads write objects to `<domain>-cloud-drive`.

- [ ] **T3.2: Implement FreshRSS, Linkding, and VPN-Only Syncthing Quadlets**
  - **Files:** `host/quadlets/freshrss.container`, `host/quadlets/linkding.container`, `host/quadlets/syncthing.container`, `host/config/syncthing/config.xml.tmpl`
  - **Traces:** `FR-SVC-006`, `FR-SVC-007`, `NFR-SEC-003`; SDS §4.7
  - **Work:**
    - Define `freshrss.container` (`docker.io/freshrss/freshrss:1.24`, `--memory=128m`, SQLite storage in `/srv/freshrss`).
    - Define `linkding.container` (`docker.io/sissbruecker/linkding:1.36`, `--memory=192m`, SQLite storage in `/srv/linkding`).
    - Define `syncthing.container` (`docker.io/syncthing/syncthing:1.28`, `--memory=192m`, `Requires=wg-quick@wg0.service`, `After=wg-quick@wg0.service`, `PublishPort=10.8.0.1:8384:8384/tcp` and `10.8.0.1:22000:22000/tcp`) with discovery, relays, and NAT-PMP disabled.
  - **Verification:** Confirm FreshRSS Google Reader API responds, Linkding `/admin` returns 404 off-VPN, and `ss -tulnp` shows Syncthing bound only to `10.8.0.1`.

---

## Phase 4: Ente Photos (Postgres, Museum, Web) on S3

- [ ] **T4.1: Implement Postgres, Ente Museum, and Ente Web Quadlets and Configuration**
  - **Files:** `host/quadlets/postgres.container`, `host/quadlets/ente-museum.container`, `host/quadlets/ente-web.container`, `host/config/ente/museum.yaml.tmpl`, `host/bootstrap.sh`
  - **Traces:** `FR-SVC-004`, `FR-STORAGE-002`, `FR-STORAGE-003`, `NFR-SEC-003`; SDS §4.8; ADR-0003, ADR-0012
  - **Work:**
    - Define `postgres.container` (`docker.io/library/postgres:16-alpine`, `--memory=256m`, internal-only on `selfhosted.network`, data at `/srv/ente/postgres`).
    - Define `ente-museum.container` (`ghcr.io/ente-io/server`, `--memory=192m`, ordered after `postgres.service`) and `museum.yaml.tmpl` configured for `<domain>-ente-photos`, `https://albums.<domain>`, `stalwart:587` SMTP, and SSM-rendered encryption/JWT keys.
    - Define `ente-web.container` (`ghcr.io/ente-io/web`, `--memory=96m`, ordered after `ente-museum.service`) serving `photos.<domain>` (`:3000`) and `albums.<domain>` (`:3002`).
    - Execute ADR-0003 compatibility test with empty S3 credentials (IMDSv2 instance profile); record the outcome in `specs/adr/0003-ente-s3-auth.md`.
  - **Verification:** Upload a test photo from Ente web/mobile, verify the encrypted object lands in `<domain>-ente-photos` (`us-west-2`) and replicates to `<domain>-ente-photos-replica` (`us-east-2`), and open a shared album link on `https://albums.<domain>`.

---

## Phase 5: Backups, Health Timers, Client Docs, Runbooks, and Verification

- [ ] **T5.1: Implement Nightly Restic Backup Script and Exclude Rules**
  - **Files:** `host/sbin/backup-to-s3.sh`, `host/config/restic/excludes`, `host/systemd/restic-backup.service`, `host/systemd/restic-backup.timer`
  - **Traces:** `NFR-BKP-001`, `NFR-BKP-002`; SDS §5.1
  - **Work:**
    - Write `host/sbin/backup-to-s3.sh` performing SQLite `.backup` dumps (`forgejo`, `ntfy`, `sftpgo`, `linkding`, `freshrss`), `pg_dumpall | zstd` (`postgres`), Stalwart RocksDB archive, `restic backup` to `s3:https://s3.us-west-2.amazonaws.com/<domain>-ec2-backups`, `restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune`, Sunday `restic check --read-data-subset=5%`, CloudWatch `SelfHost/BackupSuccess=1` metric publishing, and ntfy `/alerts` notifications.
    - Write `host/config/restic/excludes` and `restic-backup.{service,timer}` (`03:15:00 UTC`).
  - **Verification:** `bash -n host/sbin/backup-to-s3.sh`; trigger `systemctl start restic-backup.service` and confirm `restic snapshots` and CloudWatch metric datapoint.

- [ ] **T5.2: Implement Systemd Failure Alerting, Disk Check, Cert Check, and Podman Prune Units**
  - **Files:** `host/systemd/notify-ntfy@.service`, `host/systemd/disk-check.service`, `host/systemd/disk-check.timer`, `host/systemd/cert-check.service`, `host/systemd/cert-check.timer`, `host/systemd/podman-prune.service`, `host/systemd/podman-prune.timer`, `host/sbin/disk-check.sh`, `host/sbin/cert-check.sh`
  - **Traces:** `NFR-RES-001`, `NFR-OPS-001`, `NFR-OPS-002`; SDS §5.2
  - **Work:**
    - Implement `notify-ntfy@.service` for systemd `OnFailure=` notifications.
    - Implement `disk-check.sh` + timer (alerts ntfy and publishes metric when `/` or `/srv` > 75%).
    - Implement `cert-check.sh` + timer (alerts ntfy when any Caddy or Stalwart TLS certificate has < 14 days remaining).
    - Implement `podman-prune.{service,timer}` for weekly `podman image prune -af`.
  - **Verification:** `bash -n host/sbin/disk-check.sh host/sbin/cert-check.sh`.

- [ ] **T5.3: Author Desktop and Mobile Client Reference Configurations**
  - **Files:** `clients/desktop/README.md`, `clients/desktop/aws-sso-bedrock.ini.example`, `clients/desktop/wg-split.conf.example`, `clients/desktop/wg-full.conf.example`, `clients/mobile/README.md`, `clients/mobile/termux-secrets-sync.md`
  - **Traces:** `FR-NET-001`, `FR-SVC-001`, `FR-SVC-008`; OVERVIEW §13, §14; ADR-0001, ADR-0004, ADR-0011, ADR-0013
  - **Work:**
    - Document protocol endpoints for desktop (WireGuard split/full profiles, JMAP, CalDAV/CardDAV, WebDAV, Git/SSH, secrets repo sync, Google Reader API, ntfy, and IAM Identity Center `BedrockInvoke` permission set JSON + `~/.aws/config` SSO profile).
    - Document mobile setup checklist (WireGuard app with streaming exclusions, ntfy UnifiedPush distributor, Ente Photos custom server URL, and Termux + Git-synced secret manager SSH key setup).
  - **Verification:** Review against ADR-0011 (protocols/endpoints on desktop; server-coupled apps only on mobile).

- [ ] **T5.4: Author Operational Runbooks**
  - **Files:** `docs/runbooks/deploy.md`, `docs/runbooks/ses-production.md`, `docs/runbooks/restore.md`, `docs/runbooks/upgrade-major.md`, `docs/runbooks/rotate-secrets.md`
  - **Traces:** `NFR-BKP-002`, `NFR-SEC-001`, `NFR-OPS-001`; OVERVIEW §10.4, §16, §17
  - **Work:**
    - Write `deploy.md` (first-time deploy, app admin creation, signup lockdown, secrets repo branch protection, config-only update workflow).
    - Write `ses-production.md` (SES sandbox exit request template, bounce/complaint monitoring, DMARC warm-up from `p=none` to `p=quarantine`, optional EIP rDNS request).
    - Write `restore.md` (step-by-step bare-metal recovery inside the 2-hour RTO, SQLite/Postgres/Stalwart dump restoration, and cross-region photo replica recovery from `us-east-2`).
    - Write `upgrade-major.md` (pre-upgrade DLM snapshot + restic run, stream tag bump in Quadlets, rollback procedure).
    - Write `rotate-secrets.md` (annual SES SMTP / IAM key rotation, SSM update + `bootstrap.sh` re-render, and Git-synced secret manager master-key re-encryption + history rewrite workflow).
  - **Verification:** Walkthrough against `OVERVIEW.md §10.4` and `§17`.

- [ ] **T5.5: Implement End-to-End Post-Deploy Verification Script (`scripts/verify.sh`)**
  - **Files:** `scripts/verify.sh`
  - **Traces:** `FR-INFRA-003`, `FR-INFRA-004`, `FR-NET-002`, `FR-NET-003`, `FR-NET-004`, `FR-SVC-002`, `NFR-BKP-001`; OVERVIEW §1.4, §17.4; SDS §5.3
  - **Work:**
    - Implement automated checks in `scripts/verify.sh` covering:
      1. Public DNS assertions (`A`, `MX`, `SPF`, `DMARC`, `DKIM`, `SRV`) against `1.1.1.1`.
      2. Split-horizon DNS assertions (`10.8.0.1` answer for all 9 hostnames) against `10.8.0.1`.
      3. `nmap` TCP (`22, 25, 80, 443, 465, 587, 993`) and UDP (`51820`) port-allowlist verification against the Elastic IP.
      4. Off-VPN (`404`) vs On-VPN (`200`/`302`) admin path enforcement checks across `git.`, `mail.`, `files.`, and `links.`.
      5. TLS certificate validity (> 14 days remaining) across all HTTPS and mail endpoints.
      6. CloudWatch `SelfHost/BackupSuccess` metric and alarm status check.
  - **Verification:** `bash -n scripts/verify.sh` and dry-run help/usage check.
