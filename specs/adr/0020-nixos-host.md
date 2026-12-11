# ADR-0020: NixOS host configured by a flake; AWS CDK for AWS resources; pull-based deploys from a CI-built binary cache

- **Status:** Accepted *(amended by [ADR-0021](0021-services-vpn-only-and-theme.md): resolves all pending service choices to 100% native NixOS modules (`soft-serve`, `Miniflux`, `Atuin`, API-only `Ente`; zero OCI containers), removes public TCP `22`/`80`, names host & Rust host binary `yozakura`, and adds Dracula-Sakura theme input)*
- **Date:** 2026-12-11
- **Decision ID:** -
- **Related:** ADR-0002, ADR-0003, ADR-0004, ADR-0007, ADR-0008, ADR-0009, ADR-0012, ADR-0016, ADR-0017, ADR-0018 *(amended)*, ADR-0019 *(unchanged)*; `FR-HOST-001`, `FR-HOST-002`, `FR-HOST-003`, `NFR-SEC-003`, `NFR-SEC-007`, `NFR-SEC-008`, `NFR-BKP-001`, `NFR-OPS-001`; SDS §2.6-2.7, §2.12, §3, §4, §5; OVERVIEW P3, §3, §4.3, §6, §10-§11, §16, §17; `AGENTS.md`

## Context

The earlier Ubuntu 24.04 + bash bootstrap + rootful Podman Quadlets architecture proved fragile in design review: netavark DNAT conflicted with host `nftables` `forward` and `postrouting` rules (causing public drops and VPN admin lockout), Quadlet units could not template host metadata natively, and UserData edits risked instance replacement. Meanwhile, the owner prefers declarative, reproducible host configuration with atomic activation and boot-level rollback, and is comfortable operating NixOS.

At the same time, AWS CDK (TypeScript) remains well-suited for cloud infrastructure (VPC, Security Group, Elastic IP, EC2 LaunchTemplate, retained `/srv` volume, S3 buckets and replicas, Route 53, SES, IAM Identity Center, alarms, and budgets). Keeping a clean boundary between **CDK for AWS resources** and **NixOS flake for everything inside the instance** eliminates imperative bootstrap scripts and container networking workarounds while preserving every cloud-layer security control.

Note on numbering: `ADR-0017` (digest-pinned container updates), `ADR-0018` (Rust tooling), and `ADR-0019` (client-encrypted S3 file storage via `rclone crypt`) were already accepted, so this decision is recorded as `ADR-0020` and its two new host security requirements as `NFR-SEC-007` and `NFR-SEC-008`.

## Decision

### 1. Ownership Split: AWS CDK + NixOS Flake
- **AWS CDK (TypeScript)** owns every AWS resource: VPC, Security Group, Elastic IP, EC2 instance and LaunchTemplate, instance role, retained `/srv` volume, S3 buckets and `us-east-2` replicas, **Nix binary cache bucket** (`<bucket-prefix>-nix-cache`), Route 53, SES, SSM parameters, CloudWatch alarms, DLM snapshots, AWS Budgets, IAM Identity Center permission sets, and the **GitHub OIDC deploy role + `Selfhost-Switch` SSM document + AMI build role**.
- **NixOS Flake (`flake.nix`, `flake.lock`, `nix/`)** pinned to the current stable release branch (`nixos-26.11`, verified 2026-12-11) owns everything inside the instance: kernel, packages, native service modules, pinned UIDs/GIDs (`nix/hosts/server/users.nix`), `nftables` firewall, WireGuard, `sshd`, systemd units/timers, backups, `chrony`, and `journald`. Single-package version bumps use explicit documented overlays in `nix/pkgs/`.
- **Services run as native NixOS modules** wherever `nixpkgs` provides them. Verified against `nixos-26.11`: `services.openssh`, `services.blocky` (`0.38.0`), `services.caddy` (`2.11.9`), `services.stalwart` (package override in `nix/pkgs/` to Stalwart 1.x if needed), `services.forgejo` (`forgejo-lts` / `17.0.2`; `services.soft-serve` `0.12.4` also available pending owner decision), `services.ntfy-sh` (`2.38.3`), `services.postgresql` (major version pinned explicitly, e.g. `pkgs.postgresql_16`), `services.ente` (`api` + `web`, with `web` pending owner decision), `services.freshrss` (`services.miniflux` `2.3.6` also available pending owner decision), `services.linkding` (`1.47.0`, pending keep/drop decision), and `services.chrony`.
- Any service not run as a native module runs via `virtualisation.oci-containers` (Podman backend), publishing **exclusively on `127.0.0.1`** (or a Unix socket) behind the native reverse proxy, eliminating netavark public DNAT completely. Remaining OCI images keep `@sha256:` digest pins (`ADR-0017`).

### 2. Custom Flake-Built AMI and First Boot
- Build the ARM64 EC2 AMI directly from the flake (`amazon-image` module / `nixos-generators` output) in a manual-dispatch GitHub Actions workflow, upload via VM Import, and register the private AMI. Do not rely on public NixOS AMIs (90-day GC and historical publishing gaps).
- Record the built AMI ID in `cdk/config.json` (placeholder `ami-0123456789abcdef0` in examples). Changing the AMI ID deliberately replaces the instance following the instance-replacement runbook.
- **Disable `amazon-init`:** Set `virtualisation.amazon-init.enable = false` (verified exact option name in `nixos-26.11/nixos/modules/virtualisation/amazon-init.nix`) so EC2 UserData is never evaluated as Nix config. UserData stays empty or constant; IMDSv2 stays required with hop limit 2.
- Root EBS volume increases from 20 GB to **30 GB gp3 encrypted** for `/nix` and generations (`nix.gc` weekly deleting generations > 30 days, store optimisation enabled, `boot.loader.*.configurationLimit = 10`).
- The retained 40 GB `/srv` EBS data volume is formatted once with label `srv` by a guarded oneshot and mounted via `fileSystems."/srv" = { device = "/dev/disk/by-label/srv"; ... }`. All service users have pinned UIDs/GIDs in `nix/hosts/server/users.nix` so `/srv` ownership survives instance rebuilds.

### 3. CI-Built Binary Cache and Pull-Based Deploy Pipeline
The 4 GiB EC2 host **never evaluates or builds** its own NixOS configuration:
1. On merge to `main`, an `ubuntu-24.04-arm` (or ARM64 Nix) CI runner runs `nix fmt -- --check`, `statix check`, `deadnix`, `nix flake check`, and builds `.#nixosConfigurations.server.config.system.build.toplevel`.
2. CI signs the closure with the binary cache private key (GitHub Actions secret; matching public key baked into `nix.settings.trusted-public-keys`) and pushes it with `nix copy` to `s3://<bucket-prefix>-nix-cache?region=us-west-2`.
3. CI assumes the CDK-provisioned GitHub OIDC role (trust policy restricted strictly to `repo:vixygrey/vixygrey-server-setup:ref:refs/heads/main`), writes the store path to SSM `/vixygrey-server/deploy/system-path` (`String`), and invokes `ssm:SendCommand` using custom document `Selfhost-Switch` targeting instances tagged `selfhost=server`.
4. `Selfhost-Switch` on the host reads `/vixygrey-server/deploy/system-path`, runs `nix-store --realise <path>` from the S3 binary cache via the instance profile, sets `/nix/var/nix/profiles/system`, executes `<path>/bin/switch-to-configuration switch`, and reports success or failure to ntfy `/alerts`.
5. `system.autoUpgrade` is disabled. Weekly scheduled CI opens a `flake.lock` bump PR (urgent security advisories trigger an immediate PR). Kernel updates trigger a scheduled reboot in the post-backup reboot window (`05:30 UTC`) only when `/run/booted-system/kernel` differs from `/run/current-system/kernel`. Rollback runs a documented SSM command switching to the prior profile generation.

### 4. Secrets Delivery (Zero Secrets in `/nix/store`, `NFR-SEC-008`)
- AWS SSM Parameter Store (`/vixygrey-server/*`, dual-ARN grant on `parameter/vixygrey-server` and `parameter/vixygrey-server/*`) remains the sole secret store. No secrets (not even encrypted `sops-nix` or `agenix` files) are committed to this public repository.
- `selfhost-secrets.service` (oneshot ordered before every secret-consuming unit) fetches decrypted parameters recursively via `GetParametersByPath` and writes each secret to `/run/secrets/<name>` on **tmpfs** with mode `0400` owned by the consuming service user.
- Services consume secrets strictly via `*File` options (`passwordFile`, etc.), systemd `LoadCredential=`, or `EnvironmentFile=` pointing into `/run/secrets`. Secret values never enter `/nix/store` (which is world-readable).
- Initial implementation uses a small script with `pkgs.awscli2`; optional replacement with a minimal Rust secret-fetcher packaged in `nix/pkgs/` remains available.

### 5. Native `nftables` Firewall and Systemd Sandboxing (`NFR-SEC-007`)
- `networking.nftables` owns the entire ruleset declaratively (no Podman/netavark `flush ruleset` conflicts; no public container DNAT):
  - `input`: public TCP `22` (Git), `25`, `80`, `443`, `465`, `587`, `993`, UDP `51820`; `wg0` (`10.8.0.0/24`) for `sshd`, Blocky DNS, and proxy VPN listener; everything else dropped.
  - `forward`: VPN egress (`wg0` -> uplink) only.
  - `postrouting`: masquerade `10.8.0.0/24` strictly on the uplink interface (configured via a NixOS option verified for Nitro `ens5`).
- Host `sshd` binds strictly to `10.8.0.1:22` (ordered after `wg0`). Public port `22` is bound by the Git server's built-in SSH listener on the instance private IP (`settings.server.SSH_LISTEN_HOST` in Forgejo or `ssh.listen_addr` in Soft-Serve, granted `CAP_NET_BIND_SERVICE`), or via `AuthorizedKeysCommand` on a single `sshd` if the chosen Git service cannot bind a specific address.
- Every native service enforces systemd sandboxing (`ProtectSystem=strict`, `PrivateTmp=true`, `NoNewPrivileges=true`, minimal `CapabilityBoundingSet`, `DynamicUser` where state permits) targeting `systemd-analyze security <unit>` exposure <= `4.0` (with explicit documented exceptions).

### 6. Reconciliation with Earlier ADRs
- **`ADR-0018` (Rust Tooling) amended:**
  - **C1 (`rustic` + `restic` verifier):** Unchanged; packaged via Nix (`pkgs.rustic` / `nix/pkgs/` override + `pkgs.restic`) and scheduled by `nix/hosts/server/backup.nix`.
  - **C2 (Ferron PoC gate):** Unchanged (`Caddy` active after `2.8.1` failed Criterion 8; `pkgs.ferron` `2.8.1` is in `nixos-26.11` for future re-evaluation once native CLI config validation ships).
  - **C3 (`vixygrey-agent` Rust host agent):** Mostly superseded. Bundle fetch, template rendering, host facts, and metadata-tag delivery are eliminated by NixOS + `Selfhost-Switch`; only SSM secret fetching (§4, optionally in Rust under `nix/pkgs/`) remains relevant.
  - **C4 (`youki` OCI runtime):** Narrowed strictly to any remaining `oci-containers` workloads; deferred as an optional later evaluation.
  - **Binary manifest (`host/manifest/binaries.toml`):** Replaced by `flake.lock` and Nix fixed-output hashes.
- **`ADR-0017` (Renovate digest pinning):** Replaced by `flake.lock` update PRs for native Nix packages; digest pins apply only to any remaining `oci-containers` images.
- **`ADR-0019` (`rclone crypt` direct to S3 + archive bucket + Identity Center):** Completely unchanged.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Ubuntu 24.04 + bash bootstrap + Podman Quadlets | Familiar OS; container isolation | Imperative bootstrap drift; netavark DNAT vs nftables conflicts; Quadlet templating gaps; weaker rollback |
| Fedora CoreOS + Ignition | Immutable OS | Still container-first; custom bootstrap still needed for secrets and services |
| Push deploys over SSH (`deploy-rs` / `colmena`) | Simple CLI push | Requires operator laptop and active VPN; harder to enforce CI-only reviewed deploys |
| On-host `nixos-rebuild switch` | No binary cache bucket | Exhausts 4 GiB RAM during Rust/nixpkgs evaluation and builds |
| `sops-nix` / `agenix` | Native Nix secret decryption | Commits encrypted secret blobs into a public GitHub repository (violates public-repo hygiene policy) |

## Consequences

- Every host change is reviewed in a PR, type/lint-checked (`nix flake check`, `statix`, `deadnix`), reproducibly built in CI, signed into S3, and switchable with single-command generation rollback.
- Two independent deploy pipelines now exist: AWS infrastructure (`cdk deploy`) and NixOS host state (`nix.yml` -> `Selfhost-Switch`).
- Security patch latency depends on `flake.lock` bump PR cadence (weekly scheduled + immediate advisory bumps).
- Upstream version lag in stable `nixpkgs` (such as Stalwart 1.x or `rustic`) is handled explicitly via overlays in `nix/pkgs/`.
- Adds `<bucket-prefix>-nix-cache` (90-day lifecycle expiry), a branch-locked GitHub OIDC deploy role, `Selfhost-Switch` SSM document, and an AMI build IAM role in CDK.
