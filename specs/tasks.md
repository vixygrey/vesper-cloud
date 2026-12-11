# Implementation Task Plan

- **Project:** `vixygrey-server`
- **Status:** Specifications & ADRs Complete through `ADR-0020` (NixOS Host + AWS CDK); Ready for NixOS Foundation & CDK Alignment
- **Precedence:** Tracks execution order; implementation details follow [`specs/design.md`](./design.md) and acceptance criteria follow [`specs/requirements.md`](./requirements.md)
- **Host Platform:** **NixOS** (`nixos-26.11` flake) built in CI + signed S3 cache + `Selfhost-Switch` pull deploy; **AWS CDK (TypeScript)** owns all AWS resources

---

## Phase Overview and Dependency Graph

```mermaid
flowchart LR
    P0["Phase 0: Architecture, ADRs (0001-0020) & Specs (Done)"] --> P05["Phase 0.5: NixOS Flake, CI Cache/AMI, OIDC & Selfhost-Switch"]
    P05 --> P1["Phase 1: CDK Alignment (ADR-0019/0020) + Core NixOS Plane (WG, nftables, Blocky, Caddy, Git, ntfy, backup.nix)"]
    P1 --> P2["Phase 2: Stalwart 1.x Mail/DAV, SES Relay & Mail DNS"]
    P2 --> P3["Phase 3: Direct S3 Drive/Archive (rclone crypt), Reader & Bookmarks"]
    P3 --> P4["Phase 4: Ente Photos (Postgres + Ente) on S3"]
    P4 --> P5["Phase 5: Health Timers, Client Docs, Runbooks, Verify & Go-Live Drills"]
```

| Phase | Milestone | Key Deliverables |
|---|---|---|
| **Phase 0** | Architecture, ADRs & Specs *(Completed)* | `OVERVIEW.md`, `specs/adr/0001-*.md` to `0020-*.md`, `specs/requirements.md`, `specs/design.md`, `AGENTS.md` |
| **Phase 0.5** | Repository Guardrails & NixOS Flake Foundation *(ADR-0020)* | Existing CI/pre-commit/Renovate guardrails *(done)* + `flake.nix` (`nixos-26.11`), `nixfmt`/`statix`/`deadnix`/`nix flake check`, `.github/workflows/{nix,ami,flake-update}.yml`, CDK `NixCacheConstruct` & `DeployConstruct` (OIDC + `Selfhost-Switch` + AMI build role), bootable base AMI, and SSM rollback test |
| **Phase 1** | CDK Alignment & Core NixOS Plane | CDK `ADR-0019` buckets (`-drive`, `-drive-replica`, Object-Lock `-archive`) & Identity Center (`DriveSync`, `ArchiveWrite`, `BedrockInvoke`); remove legacy `host/` bash bootstrap & Quadlets; NixOS `users.nix`, `hardware-ec2.nix`, `secrets.nix`, `firewall.nix`, `wireguard.nix`, `openssh`, `blocky`, `caddy`, Git hosting, `ntfy-sh`, and `backup.nix` (`rustic` + `restic`) |
| **Phase 2** | Mail, Calendar & Contacts | `nix/hosts/server/services/stalwart.nix` (1.x overlay in `nix/pkgs/` if needed), Route 53 DNS-01 ACME, S3 `mail-blobs`, SES `:587` relay, Auto-ban, online RocksDB backup, mail DNS (`MX`, `SPF`, `DMARC`, `SRV`, SES Easy DKIM) |
| **Phase 3** | Direct-to-S3 `rclone crypt`, Reader & Bookmarks | `clients/` `rclone crypt` configs (`drive-crypt`, `archive-crypt`), desktop `bisync` timer + ntfy alert, Termux on-demand guide; NixOS RSS module (`freshrss` / pending `miniflux`) and Bookmarks (`linkding` / pending keep or drop) |
| **Phase 4** | End-to-End Encrypted Photos (Ente) | NixOS `services.postgresql` (pinned major 16) + `services.ente` (or loopback `oci-containers`; web pending), ADR-0003 IMDSv2 outcome, `us-east-2` photo replication verification |
| **Phase 5** | Health Timers, Runbooks, Verify & Go-Live Drills | NixOS `disk-check`/`cert-check` timers, `clients/`, complete runbooks (`deploy`, `rollback`, `kernel-reboot`, `replace-instance`, `cache-gc`, `crypt-key-escrow`, `archive-restore`, `lost-device`, `restore`, `ses-production`, `upgrade-major`, `rotate-secrets`), `scripts/verify.sh` (incl. `systemd-analyze security <= 4.0`), and mandatory go-live restore + bisync + Deep Archive drills (`T5.6`) |
---

## Phase 0: Architecture Decisions and Specifications (Completed)

- [x] **T0.1:** Settle architectural decisions D1 through D14 (`OVERVIEW.md §18`).
- [x] **T0.2:** Author Architecture Decision Records ADR-0001 through ADR-0020 (`specs/adr/`).
- [x] **T0.3:** Author and review-remediate System Requirements Specification (`specs/requirements.md`).
- [x] **T0.4:** Author and review-remediate System Design Specification (`specs/design.md`).

---

## Phase 0.5: CI, Pre-Commit Security Hooks, and Renovate (Completed)

- [x] **T0.5.1: Add GitHub Actions CI Workflow and Privacy Scanner** *(merged in `#3`)*
  - **Files:** `.github/workflows/ci.yml`, `scripts/check-privacy.sh`
  - **Traces:** `NFR-SEC-001`, `NFR-SEC-003`; AGENTS.md §2, §3
  - **Work:**
    - Create `scripts/check-privacy.sh` blocking non-placeholder AWS account IDs (anything other than `123456789012`), real Route 53 zone IDs, and private key headers in tracked files.
    - Create `.github/workflows/ci.yml` running `gitleaks`, `scripts/check-privacy.sh`, Conventional PR title / commit checks, `shellcheck`/`shfmt`, `nft -c -f`, `caddy validate` (via Podman/container), `/usr/libexec/podman/quadlet -dryrun`, CDK `tsc --noEmit` + Jest + `cdk synth`, and markdown link checks.
    - Enable GitHub secret scanning and push protection on the repository.
  - **Verification:** CI workflow runs green on the PR adding it.

- [x] **T0.5.2: Add Local Pre-Commit Hook and Renovate Configuration** *(merged in `#3`)*
  - **Files:** `.githooks/pre-commit`, `scripts/install-hooks.sh`, `renovate.json`
  - **Traces:** `NFR-SEC-001`, `NFR-SEC-003`, `NFR-OPS-001`; ADR-0017
  - **Work:**
    - Create `.githooks/pre-commit` invoking `gitleaks protect --staged` (when installed) and `scripts/check-privacy.sh`, plus `scripts/install-hooks.sh` (`git config core.hooksPath .githooks`).
    - Create `renovate.json` with a custom `regex` manager matching Podman Quadlet `Image=...` lines in `host/quadlets/*.container`, plus `npm` (`cdk/package.json`) and `github-actions`, enforcing `pinDigests: true` and conventional commit titles (`chore(deps): ...`).
  - **Verification:** Run `.githooks/pre-commit` against staged files and validate `renovate.json` JSON syntax.

- [ ] **T0.5.3: Scaffold NixOS Flake (`flake.nix`, `nix/`), Formatters/Linters, and Nix CI (`ADR-0020`)**
  - **Files:** `flake.nix`, `flake.lock`, `nix/hosts/server/{default,hardware-ec2,users,firewall,wireguard,secrets}.nix`, `nix/lib/hardening.nix`, `.github/workflows/nix.yml`, `.github/workflows/flake-update.yml`
  - **Traces:** `FR-HOST-001`, `FR-HOST-002`, `NFR-SEC-005`, `NFR-SEC-007`, `NFR-SEC-008`; SDS §3.1, §3.3; ADR-0020
  - **Work:**
    - Pin `nixpkgs` to `nixos-26.11` in `flake.lock`; configure `virtualisation.amazon-init.enable = false`, `system.autoUpgrade.enable = false`, `boot.loader.*.configurationLimit = 10`, weekly `nix.gc` (30d), store optimisation, `/srv` by-label mount, 2 GiB swapfile, `chrony` (`169.254.169.123`), `journald` 14d/256M cap, and `users.nix` static UIDs/GIDs.
    - Implement `selfhost-secrets.service` (SSM `/vixygrey-server/*` -> tmpfs `/run/secrets` `0400`) and shared systemd sandboxing preset (`ProtectSystem=strict`, `PrivateTmp`, `NoNewPrivileges`, exposure `<= 4.0`).
    - Add `.github/workflows/nix.yml` running `nix fmt -- --check`, `statix check`, `deadnix`, `nix flake check`, ARM64 `toplevel` build, signing into `${bucketPrefix}-nix-cache`, SSM `/vixygrey-server/deploy/system-path` update, and `Selfhost-Switch` trigger on `main`; add weekly `flake-update.yml`.
  - **Verification:** All Nix linters and `nix flake check` pass in CI; zero secrets appear in evaluated store derivations.

- [ ] **T0.5.4: Implement CDK `NixCacheConstruct`, `DeployConstruct`, Custom AMI Workflow, and Rollback Verification (`ADR-0020`)**
  - **Files:** `cdk/lib/constructs/{nix-cache,deploy,compute}.ts`, `cdk/lib/props.ts`, `cdk/config.example.json`, `cdk/lib/selfhost-stack.ts`, `cdk/test/*.test.ts`, `.github/workflows/ami.yml`
  - **Traces:** `FR-INFRA-004`, `FR-HOST-001`, `FR-HOST-002`, `FR-HOST-003`, `NFR-SEC-002`; SDS §2.6, §2.7, §2.12; ADR-0020
  - **Work:**
    - Replace `ConfigBundleConstruct` + Ubuntu SSM AMI + UserData loader with `NixCacheConstruct` (`${bucketPrefix}-nix-cache`, 90d lifecycle), `DeployConstruct` (branch-locked GitHub OIDC deploy role, `Selfhost-Switch` SSM document with kernel-diff `05:30 UTC` reboot logic, manual AMI build OIDC role + `vmimport` role), custom `amiId` in config (`ami-0123456789abcdef0`), 30 GB encrypted root volume, and `selfhost=server` instance tag.
    - Implement manual-dispatch `.github/workflows/ami.yml` building the flake ARM64 `amazon-image`, importing snapshot, and registering private AMI.
    - Boot an empty-but-working NixOS host from the custom AMI, trigger a `Selfhost-Switch` pull deploy, and verify SSM rollback to generation `N-1`.
  - **Verification:** CDK Jest tests pass; fresh custom AMI boots with SSM online, `Selfhost-Switch` succeeds, and rollback restores generation `N-1`.

---

## Phase 1: CDK Core, Public A Records, Host Bootstrap, VPN, Blocky, Caddy, Forgejo, ntfy, and Phase-1 Backup

### 1.1 CDK Project Scaffolding and Multi-Stack Core

- [x] **T1.1: Initialize CDK TypeScript Project and Typed Configuration (with Staging Support)** (`#4`)
  - **Files:** `cdk/package.json`, `cdk/tsconfig.json`, `cdk/cdk.json`, `cdk/config.example.json`, `cdk/lib/props.ts`
  - **Traces:** `FR-INFRA-001`, `FR-INFRA-006`, `NFR-SEC-001`; SDS §2.1
  - **Work:**
    - Initialize `cdk/` with `aws-cdk-lib`, `constructs`, `typescript`, `jest`, and `ts-jest`.
    - Implement `SelfhostConfig` in `cdk/lib/props.ts` with runtime validation for `bucketPrefix` (dot-free, non-identifying), `serviceHostnames` (canonical single source for Route 53 + Blocky), and `-c configFile=...` staging override support.
  - **Verification:** `cd cdk && npm test && npx tsc --noEmit`.

- [x] **T1.2: Implement `NetworkingConstruct` (Single-AZ VPC, S3 Endpoint, EIP, 8-Port Security Group)** (`#5`)
  - **Files:** `cdk/lib/constructs/networking.ts`
  - **Traces:** `FR-INFRA-002`, `FR-INFRA-003`; SDS §2.3; ADR-0006, ADR-0007
  - **Work:**
    - Provision `/24` IPv4-only VPC (`maxAzs: 1`, `natGateways: 0`, one public subnet) with S3 Gateway Endpoint and retained `CfnEIP`.
    - Create public edge Security Group with exactly 8 IPv4 ingress rules: TCP `22, 25, 80, 443, 465, 587, 993` and UDP `51820` (no UDP `443`, no IPv6 rules).
  - **Verification:** CDK Jest assertions for 0 NAT gateways, 1 S3 Gateway Endpoint, retained EIP, and exact 8 ingress rules.

- [x] **T1.3: Implement `VixygreyServerReplicaStack` and `StorageConstruct` (5 Non-Identifying Buckets + CRR)** (`#6`)
  - **Files:** `cdk/lib/replica-stack.ts`, `cdk/lib/constructs/storage.ts`
  - **Traces:** `FR-STORAGE-001`, `FR-STORAGE-002`, `FR-STORAGE-003`; SDS §2.4; ADR-0009, ADR-0012
  - **Work:**
    - Provision `${bucketPrefix}-ente-photos-replica` in `us-east-2` (versioned, `S3_MANAGED`, `BLOCK_ALL`, `enforceSSL`, `RETAIN`, 90-day noncurrent expiration).
    - Provision `${bucketPrefix}-{cloud-drive,ente-photos,mail-blobs,ec2-backups}` in `us-west-2` (versioned, `S3_MANAGED`, `BLOCK_ALL`, `enforceSSL`, `RETAIN`, 30-day noncurrent expiration, 7-day multipart abort, no Glacier transition on backups).
    - Configure CORS on `${bucketPrefix}-ente-photos` and S3 CRR using an `s3.amazonaws.com` service role with `DeleteMarkerReplication: Disabled`.
  - **Verification:** CDK Jest assertions for bucket prefix naming, encryption, versioning, lifecycle, CORS, and disabled delete-marker replication.

- [x] **T1.4: Implement `SecretsConstruct`, `ConfigBundleConstruct`, and Phase-1 Public `A` Records** (`#7`)
  - **Files:** `cdk/lib/constructs/secrets.ts`, `cdk/lib/constructs/config-bundle.ts`, `cdk/lib/constructs/dns-mail.ts`
  - **Traces:** `FR-INFRA-005`, `FR-NET-003`, `NFR-SEC-001`; SDS §2.5, §2.6, §2.8
  - **Work:**
    - Define `/vixygrey-server/*` SSM paths and scoped IAM users (`ses-smtp-relay`, plus optional feature-flagged fallback users).
    - Package `host/` as an `s3_assets.Asset` and write its URI to non-secret SSM `StringParameter` `/vixygrey-server/bundle/s3-uri` (plus host metadata including `SRV_VOLUME_ID` and `SERVICE_HOSTNAMES` to `/vixygrey-server/config/host-env`).
    - Implement `DnsMailConstruct` so Phase 1 always creates Route 53 `A` records for all `config.serviceHostnames` (enabling Phase 1 Caddy ACME for `git.` and `ntfy.`), while gating MX/SPF/DMARC/SRV/SES behind `enableMailDnsRecords` for Phase 2.
  - **Verification:** CDK Jest assertions verifying SSM bundle URI parameter, `ses-smtp-relay` policy, and all `serviceHostnames` A records.

- [x] **T1.5: Implement `ComputeConstruct` (`t4g.medium`, Dual-ARN SSM IAM Role, Constant UserData, `/srv` Volume)** (`#8`)
  - **Files:** `cdk/lib/constructs/compute.ts`
  - **Traces:** `FR-INFRA-004`, `FR-INFRA-005`, `FR-SVC-008`, `NFR-SEC-002`; SDS §2.7; ADR-0002, ADR-0004, ADR-0005, ADR-0008
  - **Work:**
    - Build `EC2-VixygreyServer-Role` with `AmazonSSMManagedInstanceCore`, primary bucket R/W, explicit `Deny` on S3 version/bucket destruction, dual-ARN SSM read grant (`parameter/vixygrey-server` **and** `parameter/vixygrey-server/*`), condition-scoped Route 53 `_acme-challenge.*` TXT permissions, and `VixygreyServer` CloudWatch namespace permission (zero Bedrock permissions).
    - Configure LaunchTemplate (`t4g.medium`, Ubuntu 24.04 ARM64 SSM AMI, IMDSv2 hop limit `2`, `UNLIMITED` credits, 20 GB encrypted gp3 root) with **constant** UserData (< 2 KB) that installs PGP-verified AWS CLI v2, reads `/vixygrey-server/bundle/s3-uri`, and runs `bootstrap.sh`.
    - Attach standalone retained 40 GB gp3 encrypted `/srv` volume (`DlmSnapshot: daily`) and associate the retained Elastic IP.
  - **Verification:** CDK Jest assertions checking constant UserData (modifying a file under `host/` does not alter the LaunchTemplate resource), dual SSM ARN grant, explicit S3 `Deny`, IMDSv2 hop limit `2`, and zero `bedrock:*` permissions.

- [x] **T1.6: Implement `MonitoringConstruct`, `BudgetsConstruct`, Optional `SsoBedrockConstruct`, and Stack Wiring** (`#9`)
  - **Files:** `cdk/lib/constructs/monitoring.ts`, `cdk/lib/constructs/budgets.ts`, `cdk/lib/constructs/sso-bedrock.ts`, `cdk/lib/selfhost-stack.ts`, `cdk/bin/app.ts`, `cdk/test/selfhost-stack.test.ts`
  - **Traces:** `FR-INFRA-006`, `NFR-OPS-002`, `NFR-OPS-003`; SDS §2.2, §2.9, §2.10, §5.4
  - **Work:**
    - Implement `MonitoringConstruct` (SNS topic, 4 CloudWatch alarms including EC2 `RECOVER` on `StatusCheckFailed_System` and 26 h missing-data alarm on `VixygreyServer/BackupSuccess`, DLM 04:00 UTC daily snapshot keeping 7).
    - Implement `BudgetsConstruct` (total monthly cost, `UsageTypeGroup` internet egress budget, and Marketplace + Bedrock cost budget so third-party Anthropic models are captured).
    - Implement optional `SsoBedrockConstruct` (`sso.CfnPermissionSet`) synthesized when `ssoInstanceArn` is provided.
    - Wire `VixygreyServerStack` and `VixygreyServerReplicaStack` in `cdk/bin/app.ts` with full Jest assertions.
  - **Verification:** `cd cdk && npm test && npx cdk synth -c configFile=config.example.json`.

### 1.2 Key Generation, Secret Seeding, and Host Bootstrap Core

- [x] **T1.7: Implement WireGuard Key Generator, Secret Seeding (with SES SigV4), and Host Deploy Scripts** (`#10`)
  - **Files:** `scripts/gen-wireguard.sh`, `scripts/seed-secrets.sh`, `scripts/deploy-host.sh`
  - **Traces:** `FR-INFRA-005`, `FR-NET-001`, `NFR-SEC-001`; SDS §2.5, §5.3; ADR-0001
  - **Work:**
    - `scripts/gen-wireguard.sh`: generates keypairs into `.secrets/wireguard/` and renders all private-key-bearing peer profiles strictly into `.secrets/clients/`.
    - `scripts/seed-secrets.sh`: generates and seeds all `/vixygrey-server/*` `SecureString` parameters (including first-run app admin passwords, bcrypt hashes, and derived SigV4 SES SMTP password for `us-west-2`), storing the restic password into the user's secret manager CLI or `0600 .secrets/restic-escrow.txt` without printing it to stdout/scrollback.
    - `scripts/deploy-host.sh`: runs `cdk deploy` and triggers SSM `SendCommand` to pull `/vixygrey-server/bundle/s3-uri` and run `bootstrap.sh` without instance replacement.
  - **Verification:** `shellcheck` and `shfmt -d` pass on all scripts.

- [x] **T1.8: Implement Host OS Hardening, Chrony, Journald Privacy Cap, `nftables`, SSH Drop-in, and `bootstrap.sh`** (`#11`)
  - **Files:** `host/bootstrap.sh`, `host/nftables/selfhost.nft.tmpl`, `host/sysctl/99-vixygrey-server.conf`, `host/ssh/sshd_config.d/10-vixygrey-server.conf`, `host/wireguard/wg0.conf.tmpl`
  - **Traces:** `FR-INFRA-004`, `FR-INFRA-005`, `FR-NET-001`, `FR-NET-002`, `NFR-PRIV-001`, `NFR-RES-001`, `NFR-OPS-001`, `NFR-OPS-004`; SDS §3.1, §3.2, §3.3
  - **Work:**
    - Configure Chrony (`169.254.169.123`), journald (`SystemMaxUse=256M`, `MaxRetentionSec=14d`), `unattended-upgrades` (`05:30 UTC`), and disable `podman-auto-update.timer`.
    - Mount `/srv` deterministically by `/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${SRV_VOLUME_ID//-}` (format only if empty) and create 2 GiB `/swapfile`.
    - Disable Ubuntu `ssh.socket`, bind `sshd` strictly to `10.8.0.1:22` after `wg-quick@wg0.service`.
    - Render `host/nftables/selfhost.nft.tmpl` with `${UPLINK_IFACE}` (no global `flush ruleset`; `forward` DNAT allowlist for public container ports + port 22 rate limit; `input` scoped to `wg0`, `lo`, `51820/udp`, and container DNS-only `10.89.0.1:53`; uplink-only masquerade preserving `10.8.0.x` to Caddy).
    - Render Quadlet `.tmpl` files and `/etc/containers/systemd/forgejo.container.d/10-publish.conf` (`${PRIVATE_IP}:22:2222/tcp`) and validate with `/usr/libexec/podman/quadlet -dryrun` before `systemctl daemon-reload`.
  - **Verification:** `shellcheck host/bootstrap.sh` and `nft -c -f` on rendered ruleset.

### 1.3 Phase 1 Services and Phase-1 Forgejo Backup Gate

- [x] **T1.9: Implement Podman Network, Blocky, and Caddy Quadlets (Exact Digests)** (`#12`)
  - **Files:** `host/quadlets/selfhosted.network`, `host/quadlets/blocky.container`, `host/config/blocky/config.yml.tmpl`, `host/quadlets/caddy.container`, `host/config/caddy/Caddyfile.tmpl`
  - **Traces:** `FR-NET-003`, `FR-NET-004`, `NFR-SEC-003`, `NFR-PRIV-001`; SDS §4.1, §4.2, §4.3; ADR-0016, ADR-0017
  - **Work:**
    - Define `selfhosted.network` (`10.89.0.0/24`).
    - Define `blocky.container` (`ghcr.io/0xerr0r/blocky:v0.38.0@sha256:...`), config rendered to `/etc/vixygrey-server/config/blocky/config.yml` from canonical `SERVICE_HOSTNAMES`.
    - Define `caddy.container` (`docker.io/library/caddy:2.11.9-alpine@sha256:...`, TCP `:80` and `:443` only, access logs disabled) and `Caddyfile.tmpl` with VPN-gated admin paths.
  - **Verification:** CI `caddy validate` and `/usr/libexec/podman/quadlet -dryrun`.

- [x] **T1.10: Implement Forgejo Rootless LTS, ntfy 2.x Declarative Auth, and Phase-1 Forgejo Restic Backup** (`#13`)
  - **Files:** `host/quadlets/forgejo.container`, `host/config/forgejo/app.ini.tmpl`, `host/quadlets/ntfy.container`, `host/config/ntfy/server.yml.tmpl`, `host/sbin/backup-to-s3.sh`, `host/config/restic/excludes`, `host/systemd/restic-backup.service`, `host/systemd/restic-backup.timer`
  - **Traces:** `FR-SVC-001`, `FR-SVC-005`, `NFR-SEC-003`, `NFR-BKP-001`; SDS §4.4, §4.5, §5.1; ADR-0007, ADR-0014, ADR-0015, ADR-0017
  - **Work:**
    - Define `forgejo.container` (`codeberg.org/forgejo/forgejo:15.0.12-rootless@sha256:...`, zero `AddCapability`, drop-in `10-publish.conf` publishing `${PRIVATE_IP}:22:2222/tcp`).
    - Define `ntfy.container` (`docker.io/binwiederhier/ntfy:v2.38.4@sha256:...`, loopback `127.0.0.1:2586:80/tcp`, declarative `auth-users`, `auth-access` with `*:up*:write-only`, and `auth-tokens`).
    - Ship `backup-to-s3.sh` (guarded with `systemd-inhibit`, `set -Eeuo pipefail`, `EXIT` trap, no auto-init, loopback ntfy alerts) in Phase 1 so the Forgejo secrets repository is backed up nightly from day one before real secrets are stored in it.
  - **Verification (Phase 1 Gate):**
    1. External connection to Caddy (`https://git.<domain>`) and Forgejo SSH (`<EIP>:22`) succeeds through `nftables` `forward` DNAT allowlist (`R1`).
    2. On-VPN access to `https://git.<domain>/-/admin` succeeds with Caddy seeing `10.8.0.x` (not `10.89.0.1`) while off-VPN returns `404` (`R2`).
    3. `systemctl reload nftables` preserves all Podman published ports (`M6`).
    4. Container cannot reach `10.8.0.1:22` (`M5`).
    5. Blocky memory footprint measured with `podman stats` (`M14`); Chrony synced to `169.254.169.123`; ntfy loopback alert and Forgejo restic backup succeed.

---

## Phase 2: Stalwart 1.x Mail, Calendar, Contacts, and Amazon SES Integration

- [x] **T2.1: Enable Mail DNS Records & SES Identity in `DnsMailConstruct`** (`#14`)
  - **Files:** `cdk/lib/constructs/dns-mail.ts`, `cdk/test/selfhost-stack.test.ts`
  - **Traces:** `FR-SVC-002`; SDS §2.8; ADR-0002, ADR-0010
  - **Work:**
    - Enable `enableMailDnsRecords: true`: apex `MX` (`10 mail.<domain>`), apex SPF `TXT`, `_dmarc` `TXT` (starting `p=none`), CalDAV/CardDAV/IMAPS/Submission `SRV` records, and `ses.EmailIdentity` with `mailFromDomain: bounce.<domain>` and Easy DKIM CNAMEs.
  - **Verification:** `cd cdk && npm test` asserting all mail Route 53 record sets and SES identity.

- [x] **T2.2: Implement Stalwart 1.x Quadlet, Declarative Plan, Online Backup, and Auto-Ban** (`#15`)
  - **Files:** `host/quadlets/stalwart.container`, `host/config/stalwart/config.json`, `host/config/stalwart/plan.ndjson.tmpl`, `host/bootstrap.sh`, `host/sbin/backup-to-s3.sh`
  - **Traces:** `FR-SVC-002`, `NFR-SEC-003`, `NFR-SEC-004`, `NFR-PRIV-001`, `NFR-BKP-001`; SDS §4.6, §5.1; ADR-0002, ADR-0009, ADR-0017
  - **Work:**
    - Define `stalwart.container` (`docker.io/stalwartlabs/stalwart:v1.2.4@sha256:...`, `PodmanArgs=--init --memory=384m`, volumes `/srv/stalwart/etc:/etc/stalwart`, `/srv/stalwart/data:/var/lib/stalwart`, `/srv/_dumps/stalwart:/var/backups/stalwart`).
    - Author `config.json` (RocksDB data store) and idempotent `plan.ndjson.tmpl` applied via `stalwart-cli apply` configuring S3 `BlobStore` (`${bucketPrefix}-mail-blobs`, `verifyAfterWrite: false`), Route 53 `DnsServer` + `AcmeProvider` (`Dns01`), SES `MtaRoute` (`Relay` on `:587`), `DataRetention` built-in online RocksDB backup (`zstd`, `size`), Auto-ban with Caddy trusted proxy headers, and internal app SMTP accounts (`forgejo@`, `sftpgo@`, `ente@`).
  - **Verification (Phase 2 Gate):** Stalwart obtains Route 53 DNS-01 cert, outbound mail via SES passes SPF/DKIM/DMARC, inbound mail writes blobs to S3, JMAP/CalDAV/CardDAV discovery succeeds, and online `StoreMaintenance` backup writes a verified `manifest.json` with zero mail downtime.

---

## Phase 2.5: Rust Tooling Adoption and Gated Proxy PoC (`ADR-0018`)

- [x] **T2.5.1: Implement Non-Apt Binary Supply-Chain Manifest, Fail-Closed Installer, and Renovate Tracking** (`#39`)
  - **Files:** `host/manifest/binaries.toml`, `host/sbin/install-manifest-binaries.sh`, `renovate.json`
  - **Traces:** `NFR-SEC-005`; SDS §3.5; ADR-0018
  - **Work:**
    - Create `host/manifest/binaries.toml` pinning exact version, ARM64 target triple, URL, SHA-256 digest, and `install_path` for `rustic` and `youki`.
    - Implement `host/sbin/install-manifest-binaries.sh` verifying SHA-256 fail-closed before placing any binary into `/usr/local/bin/`.
    - Extend `renovate.json` to track `host/manifest/binaries.toml` and `agent/` Cargo dependencies.
  - **Verification:** `shellcheck -x`, `shfmt -d -i 2 -ci`, and checksum-mismatch negative test failing closed without writing to `/usr/local/bin/`.

- [x] **T2.5.2: Implement Rust Host Agent (`agent/`, `vixygrey-agent`), Cargo CI, and ARM64 Release Workflow** (`#40`)
  - **Files:** `agent/Cargo.toml`, `agent/Cargo.lock`, `agent/deny.toml`, `agent/src/**`, `.github/workflows/ci.yml`, `.github/workflows/release-agent.yml`
  - **Traces:** `FR-HOST-001`, `NFR-SEC-005`; SDS §3.4; ADR-0018
  - **Work:**
    - Implement static `aarch64-unknown-linux-musl` (`rustls` only, AWS SDK for Rust) CLI with subcommands `bundle fetch`, `secrets render` (strict per-template variable allowlist failing on any undefined/undeclared variable, atomic writes with explicit mode/owner), `host facts`, `metric put`, and `notify`.
    - Implement redacting `Debug`/`Display` (`[REDACTED]`) for all secret types.
    - Add Cargo CI job (`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, `cargo deny check`, `cargo audit`) and tagged reproducible ARM64 release workflow.
  - **Verification:** Cargo unit tests (strict template errors + secret redaction) and all CI jobs green.

- [x] **T2.5.3: Migrate CDK UserData, `ConfigBundleConstruct`, `host/bootstrap.sh`, and `scripts/deploy-host.sh` to `vixygrey-agent`** (`#41`)
  - **Files:** `cdk/lib/props.ts`, `cdk/config.example.json`, `cdk/lib/constructs/config-bundle.ts`, `cdk/lib/constructs/compute.ts`, `cdk/test/compute.test.ts`, `cdk/test/secrets-bundle-dns.test.ts`, `host/bootstrap.sh`, `scripts/deploy-host.sh`
  - **Traces:** `FR-INFRA-005`, `FR-HOST-001`; SDS §2.6, §2.7, §3.1; ADR-0018
  - **Work:**
    - Publish `/vixygrey-server/bundle/sha256` alongside `/vixygrey-server/bundle/s3-uri` in `ConfigBundleConstruct`.
    - Enable `instanceMetadataTags: 'enabled'` on LaunchTemplate, attach `VixygreyAgentUrl` and `VixygreyAgentSha256` instance tags, and switch constant UserData to download/verify `vixygrey-agent` with zero AWS CLI installed.
    - Migrate `host/bootstrap.sh` and `scripts/deploy-host.sh` to invoke `vixygrey-agent bundle fetch`, `host facts`, `secrets render`, and `install-manifest-binaries.sh` (removing host AWS CLI and `envsubst`).
  - **Verification:** CDK Jest assertions (constant UserData, zero `awscli`, metadata tags, bundle SHA-256) and ARM64 boot check (`! command -v aws`).

- [x] **T2.5.4: Migrate Nightly Backups from `restic` to `rustic` with Tool-Neutral `backup.timer` and Independent Weekly `restic check`** (`#42`)
  - **Files:** `host/config/rustic/vixygrey-server.toml.tmpl`, `host/sbin/backup-to-s3.sh`, `host/systemd/backup.service`, `host/systemd/backup.timer`, `host/systemd/notify-ntfy@.service`, `host/bootstrap.sh`, `specs/adr/0018-rust-tooling.md`
  - **Traces:** `NFR-BKP-001`; SDS §5.1, §5.2; ADR-0018
  - **Work:**
    - Render `/etc/rustic/vixygrey-server.toml` targeting `${BUCKET_PREFIX}-ec2-backups` via OpenDAL S3 IMDSv2 (verify no static keys required; record empirical outcome in `ADR-0018`).
    - Migrate `backup-to-s3.sh` to `rustic backup` + `rustic forget --prune`, retain `restic` from apt for independent weekly `restic check --read-data-subset=5%`, and use `vixygrey-agent metric put` + `vixygrey-agent notify`.
    - Replace `restic-backup.{service,timer}` with tool-neutral `backup.{service,timer}` and migrate `notify-ntfy@.service` to `vixygrey-agent notify`.
  - **Verification:** `rustic` snapshot listed by `restic snapshots` and passes `restic check --read-data-subset=5%`.

- [x] **T2.5.5: Execute Gated Ferron Reverse Proxy PoC (10 Pass Criteria & Caddy Fallback Preservation)** (`#43`)
  - **Files:** `specs/adr/0018-rust-tooling.md` (and if PoC passes: `host/quadlets/ferron.container`, `host/config/ferron/ferron.kdl.tmpl`, `.github/workflows/ci.yml`)
  - **Traces:** `FR-NET-004`, `NFR-PRIV-001`, `NFR-RES-001`; SDS §4.3, Appendix A; ADR-0018
  - **Work:**
    - Test Ferron against all 10 PoC criteria in `ADR-0018` (per-host/per-path VPN allowlist, TCP-peer IP ignoring spoofed `X-Forwarded-For`, ACME HTTP-01 persistence, >= 1 h ntfy streams + unbuffered SFTPGo/Ente uploads, CalDAV/CardDAV `301`, HTTP/3 off, access logs off, CI validation exit code, official pinned ARM64 image, <= 64 MB RSS).
    - Record evidence and outcome in `ADR-0018` `## Outcome`; promote Ferron + CI check only if all 10 pass (preserving Caddy in SDS Appendix A as fallback).
  - **Verification:** Recorded `ADR-0018` PoC evidence and green CI config validation for the active proxy.

---

## Phase 3: Reader and Bookmarks *(Completed; SFTPGo and Syncthing Superseded by ADR-0019)*

- [x] **T3.1: Implement SFTPGo Quadlet and S3 Instance-Profile Configuration** (`#16`, *superseded and removed in `T3.5.1` per `ADR-0019`*)
- [x] **T3.2: Implement FreshRSS, Linkding, and Syncthing 2.x Quadlets** (`#17`, *FreshRSS and Linkding retained; Syncthing removed in `T3.5.1` per `ADR-0019`*)

---

## Phase 3.5: Zero-Knowledge `rclone crypt` File Storage & Cold Archive Cutover (`ADR-0019`)

- [ ] **T3.5.1: Remove SFTPGo/Syncthing/`files.` and Provision Drive, Drive Replica, and Object-Lock Archive Buckets**
  - **Files:** `cdk/lib/props.ts`, `cdk/config.example.json`, `cdk/lib/replica-stack.ts`, `cdk/lib/constructs/{storage,compute,secrets,dns-mail}.ts`, `cdk/test/*.test.ts`, plus removal of superseded Ubuntu `host/` and `agent/` artifacts once NixOS modules replace them
  - **Traces:** `FR-STORAGE-001`, `FR-STORAGE-003`, `FR-STORAGE-004`, `FR-STORAGE-005`, `FR-NET-002`, `FR-NET-003`, `FR-NET-004`, `NFR-SEC-002`, `NFR-RES-001`, `NFR-BKP-001`; SDS §2.4, §2.7, §4.1, §4.3, §5.1; ADR-0012, ADR-0019, ADR-0020
  - **Work:**
    - Remove `files` from `serviceHostnames` (9 hostnames), remove SFTPGo and Syncthing configs/secrets/dumps, and retire legacy Ubuntu Quadlet/bootstrap files once superseded by NixOS modules.
    - Update `VixygreyServerReplicaStack` (`us-east-2`) to add `${bucketPrefix}-drive-replica` alongside `${bucketPrefix}-ente-photos-replica` (versioned, SSE-S3, `BLOCK_ALL`, `RETAIN`, 90d noncurrent expiry).
    - Replace `${bucketPrefix}-cloud-drive` in `StorageConstruct` with `${bucketPrefix}-drive` (day-0 `INTELLIGENT_TIERING`, 30d noncurrent expiry, 7d multipart abort, no CORS, CRR to `${bucketPrefix}-drive-replica` as `INTELLIGENT_TIERING` with delete-marker replication off) and add `${bucketPrefix}-archive` (S3 Object Lock enabled at creation with 365-day `GOVERNANCE` default retention, 366d noncurrent expiry, 7d multipart abort, no CRR).
    - Remove drive bucket completely from `EC2-VixygreyServer-Role` (allow, list, and deny statements scoped strictly to `ente-photos`, `mail-blobs`, `ec2-backups`, plus read-only `${bucketPrefix}-nix-cache`).
  - **Verification:** CDK Jest tests assert Object Lock `GOVERNANCE` 365d on `-archive`, day-0 `INTELLIGENT_TIERING` + CRR on `-drive`, zero EC2 role references to `-drive`/`-drive-replica`/`-archive`, and all CI jobs pass.

- [ ] **T3.5.2: Provision IAM Identity Center `DriveSync` and `ArchiveWrite` Permission Sets (and Optional `phone-drive` Fallback)**
  - **Files:** `cdk/lib/constructs/sso-device-access.ts`, `cdk/lib/constructs/secrets.ts`, `cdk/lib/props.ts`, `cdk/test/secrets-bundle-dns.test.ts`, `cdk/test/selfhost-stack.test.ts`, `clients/desktop/drive-sync-permission-set.json`, `clients/desktop/archive-write-permission-set.json`
  - **Traces:** `NFR-SEC-006`; SDS §2.5, §2.11, §5.4; ADR-0004, ADR-0019
  - **Work:**
    - Synthesize `DriveSync` and `ArchiveWrite` `sso.CfnPermissionSet` resources alongside `BedrockInvoke` when `ssoInstanceArn` is set, enforcing explicit denies on version purge/bucket mutation (`DriveSync`) and all deletes/Object Lock retention bypasses (`ArchiveWrite`), with zero replica access.
    - Export auditable inline JSON policy files under `clients/desktop/` for multi-account IAM Identity Center deployments.
    - Add optional `createPhoneDriveIamUser` flag (`default: false`) provisioning `vixygrey-server-phone-drive` scoped strictly to `DriveSync` as the documented mobile fallback exception.
  - **Verification:** CDK Jest assertions verify exact Allow/Deny statements on `DriveSync`, `ArchiveWrite`, and optional `phone-drive`, and zero access to replica buckets.

- [ ] **T3.5.3: Author `rclone crypt` Client Templates, Desktop `bisync` Timer, and Key Escrow / Archive Restore Runbooks**
  - **Files:** `clients/desktop/rclone.conf.example`, `clients/desktop/rclone-bisync.service.example`, `clients/desktop/rclone-bisync.timer.example`, `clients/mobile/termux-rclone.md`, `docs/runbooks/crypt-key-escrow.md`, `docs/runbooks/rclone-sync.md`, `docs/runbooks/archive-restore.md`
  - **Traces:** `FR-CLIENT-001`, `NFR-SEC-006`; SDS §4.9; ADR-0013, ADR-0019
  - **Work:**
    - Document separate `drive-crypt` and `archive-crypt` `rclone` configs using `env_auth = true` + SSO profiles (`rclone v1.76.1`, with `aws configure export-credentials` fallback).
    - Provide desktop 10-minute `bisync` timer/service templates (`--check-access`, `--max-delete 10`, `--resilient`, `--recover`, `--conflict-resolve none`, failure notification to ntfy `/alerts` via device-scoped token), media `rclone mount --vfs-cache-mode full`, and Termux on-demand phone guide.
    - Author runbooks for crypt key escrow & recovery (secret manager + offline copy, never SSM), initial `--resync`, Deep Archive upload & `rclone backend restore`, and lost-device Identity Center / `phone-drive` revocation.
  - **Verification:** `scripts/check-privacy.sh` and markdown link check green; manual dry-run validation of example configs.

- [ ] **T3.5.4: Implement Native NixOS Service Modules for Core Plane, Mail, Reader, Bookmarks, and Backups (`ADR-0020`)**
  - **Files:** `nix/hosts/server/services/{blocky,caddy,git,ntfy,stalwart,rss,bookmarks}.nix`, `nix/hosts/server/backup.nix`, `nix/pkgs/**`
  - **Traces:** `FR-NET-002`, `FR-NET-003`, `FR-NET-004`, `FR-SVC-001`, `FR-SVC-002`, `FR-SVC-005`, `FR-SVC-006`, `NFR-SEC-003`, `NFR-SEC-007`, `NFR-BKP-001`; SDS §3.2, §4, §5.1; ADR-0018, ADR-0020
  - **Work:**
    - Express Blocky, Caddy, Git hosting (Forgejo / pending Soft-Serve), ntfy, Stalwart 1.x (with `nix/pkgs/` overlay if `nixos-26.11` lags), RSS (FreshRSS / pending Miniflux), Bookmarks (Linkding / pending keep or drop), and `backup.nix` (`rustic` + weekly `restic check`) as native NixOS modules with systemd sandboxing (`<= 4.0`) and `/run/secrets` integration.
  - **Verification:** `nix flake check` passes; `systemd-analyze security` reports `<= 4.0` per unit; all Phase 1-3 acceptance checks pass on NixOS host.

---

## Phase 4: Ente Photos (PostgreSQL + Ente) on S3

- [ ] **T4.1: Implement Native NixOS PostgreSQL + Ente Module (or Loopback OCI) and ADR-0003 IMDS Test** (`#18`)
  - **Files:** `nix/hosts/server/services/{postgresql,ente}.nix`, `specs/adr/0003-ente-s3-auth.md`
  - **Traces:** `FR-SVC-004`, `FR-STORAGE-002`, `FR-STORAGE-003`, `NFR-SEC-003`, `NFR-SEC-007`; SDS §4.1, §4.8; ADR-0003, ADR-0012, ADR-0020
  - **Work:**
    - Configure `services.postgresql` (pinned `pkgs.postgresql_16`, state in `/srv/postgresql`) and `services.ente` (`museum` + optional `web` pending owner decision; or loopback-only `virtualisation.oci-containers` bound to `127.0.0.1` if custom pinning needed), targeting `${bucketPrefix}-ente-photos` and local Stalwart `:587`.
    - Execute ADR-0003 S3 instance-profile compatibility test and append a dated `## Outcome` addendum to `specs/adr/0003-ente-s3-auth.md`.
  - **Verification (Phase 4 Gate):** Photo upload lands in `${bucketPrefix}-ente-photos` (`us-west-2`), replicates to `${bucketPrefix}-ente-photos-replica` (`us-east-2`), primary deletion does NOT replicate a delete marker, and public album opens (if web enabled).

---

## Phase 5: Health Timers, Client Docs, Runbooks, Verification, and Go-Live Drills

- [ ] **T5.1: Implement NixOS Disk Check, Cert Check, and Notification Systemd Units** (`#19`)
  - **Files:** `nix/hosts/server/monitoring.nix`
  - **Traces:** `NFR-RES-001`, `NFR-OPS-001`, `NFR-OPS-002`, `NFR-SEC-007`; SDS §5.2; ADR-0020
  - **Work:**
    - Define declarative systemd units/timers for `disk-check` (> 75% `/` or `/srv`, alerting loopback ntfy and publishing `VixygreyServer/DiskUsagePercent`), `cert-check` (< 14 days on `:443` and `:993`), and `notify-ntfy@.service` reading `/run/secrets/ntfy-server-token`.
  - **Verification:** `nix flake check` passes and manual trigger delivers an alert to ntfy `/alerts`.

- [ ] **T5.2: Author Desktop and Mobile Client Reference Configurations** (`#20`)
  - **Files:** `clients/desktop/README.md`, `clients/desktop/ssh-secrets-config.example`, `clients/desktop/aws-sso-bedrock.ini.example`, `clients/desktop/bedrock-permission-set.json`, `clients/desktop/wg-split.conf.example`, `clients/desktop/wg-full.conf.example`, `clients/mobile/README.md`, `clients/mobile/termux-secrets-sync.md`
  - **Traces:** `FR-INFRA-006`, `FR-NET-001`, `FR-SVC-001`, `FR-SVC-008`, `FR-CLIENT-001`; ADR-0001, ADR-0004, ADR-0011, ADR-0013, ADR-0019
  - **Work:**
    - Document desktop protocols/endpoints (no desktop app prescriptions per ADR-0011), per-device Git deploy key + `~/.ssh/config` `Host` alias pattern, `BedrockInvoke` / `DriveSync` / `ArchiveWrite` IAM Identity Center SSO profiles, and direct-to-S3 `rclone crypt` references.
    - Document mobile setup checklist (WireGuard, ntfy UnifiedPush, Ente Photos, Termux + secrets CLI with dedicated deploy key + on-demand `rclone` drive access).
  - **Verification:** Review against ADR-0011 and `scripts/check-privacy.sh`.

- [ ] **T5.3: Author Complete Operational Runbooks (NixOS, Secrets, S3, DR)** (`#21`)
  - **Files:** `docs/runbooks/{deploy,rollback,kernel-reboot,replace-instance,cache-gc,ses-production,restore,lost-device,upgrade-major,rotate-secrets}.md`
  - **Traces:** `FR-INFRA-004`, `FR-HOST-002`, `FR-HOST-003`, `NFR-BKP-002`, `NFR-SEC-001`, `NFR-SEC-005`, `NFR-SEC-006`, `NFR-OPS-001`, `NFR-OPS-003`; SDS §2.10, §3.1, §4.9, §5.1; ADR-0018, ADR-0019, ADR-0020
  - **Work:**
    - `deploy.md`: first deploy sequence (AMI build -> `cdk deploy` -> first `Selfhost-Switch`), one-time `rustic`/`restic` init, AWS AI Cost Budget verification, secrets repo deploy keys + non-exempt force-push branch protection.
    - `rollback.md`: single-command SSM rollback to previous NixOS profile generation (`configurationLimit = 10`).
    - `kernel-reboot.md`: verifying kernel-diff detection and scheduled `05:30 UTC` post-backup reboot with inhibitor locks.
    - `replace-instance.md`: AMI rebuild + deliberate instance replacement (`rustic` backup + DLM snapshot -> stop -> detach `/srv` -> update `amiId` + `cdk deploy` -> attach `/srv` -> verify pinned UID/GID ownership).
    - `cache-gc.md`: Nix binary cache S3 90-day lifecycle and manual closure GC.
    - `ses-production.md`: SES production access request, bounce and complaint alarms, DMARC warm-up, optional EIP rDNS.
    - `restore.md`: bare-metal restore inside 2-hour RTO documenting **both `rustic` and `restic`** (alternated in quarterly drills), Stalwart `--restore-backup`, and `us-east-2` photo & drive replica recovery.
    - `lost-device.md`: lost/compromised device response (revoke WireGuard peer, Git deploy key, IAM Identity Center session or `phone-drive` IAM key, rotate secret manager master key, rotate `drive-crypt` keys if compromised).
    - `upgrade-major.md`: NixOS release branch upgrade (`nixos-26.11` -> next stable) + major service upgrade + rollback.
    - `rotate-secrets.md`: annual SES SMTP & optional IAM user key rotation (incl. 90-day `phone-drive` if enabled).
  - **Verification:** Markdown link check + walkthrough against `specs/requirements.md` and `specs/design.md`.

- [ ] **T5.4: Implement End-to-End Post-Deploy Verification Script (`scripts/verify.sh`)** (`#22`)
  - **Files:** `scripts/verify.sh`
  - **Traces:** `FR-INFRA-003`, `FR-INFRA-004`, `FR-HOST-001`, `FR-NET-002`, `FR-NET-003`, `FR-NET-004`, `FR-SVC-002`, `NFR-SEC-007`, `NFR-SEC-008`, `NFR-BKP-001`, `NFR-OPS-004`; SDS §5.3; ADR-0018, ADR-0019, ADR-0020
  - **Work:**
    - Automate public DNS (`1.1.1.1`) & split-horizon DNS (`10.8.0.1`) checks across all 9 `serviceHostnames`, external `nmap` 8-port verification, off-VPN (`404`, incl. spoofed `X-Forwarded-For`) vs on-VPN (`200`/`302`) admin checks, `systemd-analyze security <= 4.0`, `/run/secrets` tmpfs `0400` check, TLS expiry (> 14 d), Chrony sync (`169.254.169.123`), `rustic`/`restic` cross-check, and CloudWatch `VixygreyServer/BackupSuccess` alarm check.
  - **Verification:** `shellcheck scripts/verify.sh` and live execution green.

- [ ] **T5.5: Production Cutover & Staging Validation** (`#23`)
  - **Traces:** `FR-INFRA-006`, `FR-HOST-002`; OVERVIEW §1.4
  - **Work:**
    - Run custom AMI build, `cdk deploy`, `Selfhost-Switch`, and `scripts/verify.sh` against staging (`cdk/config.staging.json`), then deploy production and verify all services + alarms green.
  - **Verification:** `scripts/verify.sh` exits `0` with all checks green.

- [ ] **T5.6: Mandatory Go-Live Bare-Metal Restore, `rclone bisync`, and Deep Archive Restore Drills** (`#24`)
  - **Traces:** `NFR-BKP-002`, `FR-CLIENT-001`, `FR-STORAGE-003`, `FR-STORAGE-005`; OVERVIEW §1.4, §10.4; ADR-0018, ADR-0019, ADR-0020
  - **Work:**
    - Execute `docs/runbooks/restore.md` onto a fresh NixOS EC2 instance from a nightly `rustic` snapshot, verifying restore procedures with both `rustic` and `restic`.
    - Confirm total restore time <= 2 hours and verify existing WireGuard clients, Git secrets repo SSH, mail/JMAP, and Ente reconnect without client edits.
    - Execute initial desktop `rclone bisync --resync` against `drive-crypt:docs` (verifying `us-east-2` drive replication and delete-marker non-replication), plus a `DEEP_ARCHIVE` upload and `rclone backend restore` round-trip against `archive-crypt:` (verifying Object Lock deletion denial).
  - **Verification:** Recorded drill duration <= 2 h for both backup tools, `scripts/verify.sh` green on restored host, and verified bisync + Deep Archive restore output.

- [ ] **T5.7: Optional Later Evaluation: `youki` OCI Runtime for Any Remaining `oci-containers`** (`#44`, *narrowed & deferred per `ADR-0020`*)
  - **Files:** `specs/adr/0018-rust-tooling.md`
  - **Traces:** `NFR-SEC-003`; SDS §4.1; ADR-0018, ADR-0020
  - **Work:**
    - Only applicable if any service remains on `virtualisation.oci-containers` (Podman backend) rather than a native NixOS module; evaluate `pkgs.youki` against `ADR-0018` C4 soak criteria and record result in `ADR-0018` `## Outcome`.
  - **Verification:** Recorded outcome in `ADR-0018` `## Outcome` (or marked N/A if zero OCI containers are used).
