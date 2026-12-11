# Repository Instructions (`wychhollow`)

## 1. Core Mandate: Security, Privacy, and Engineering Integrity

- **Privacy and security are the #1 priority at all times.** Every architectural decision, IAM policy, firewall rule, container configuration, and script must default to least privilege, defense in depth, and strict isolation.
- **Do it right the first time, regardless of effort.** Implement complete, root-cause, production-grade solutions.
- **No hacks or workarounds.** Do not introduce temporary shims, permissive firewall/IAM fallbacks, disabled security checks, hardcoded overrides, or "fix later" shortcuts. If a component requires extra engineering to work cleanly under strict security constraints (such as IMDSv2 hop limits, systemd sandboxing, or split-horizon DNS), build the proper solution immediately.

## 2. Public Repository Anonymity and Secret Hygiene

This repository is **public**. Nothing committed to Git, included in commit messages, or written into Pull Requests may ever compromise the safety, security, or privacy of the live self-hosted cloud and gateway:

- **Zero secrets or keys (and zero secrets in `/nix/store`):** Never commit private keys, WireGuard keys, restic passwords, tokens, SMTP credentials, or SSM parameter values, and never commit encrypted secret blobs (`sops-nix` or `agenix`) into this public repository. All server secrets live in AWS SSM Parameter Store (`/wychhollow/secrets/*` `SecureString`, isolated from CI-writable `/wychhollow/deploy/*`) and are materialized at runtime into tmpfs `/run/secrets` (`0400`) by `selfhost-secrets.service` (`NFR-SEC-008`). Never pass secret values into Nix module options that serialize into `/nix/store` (world-readable).
- **Zero environment-identifying data:** Never commit real domain names, real AWS account IDs, Elastic IP addresses, Route 53 Hosted Zone IDs, private AMI IDs, personal email addresses, or private client device identifiers.
- **Sanitized examples only:** Tracked configuration templates and examples (`cdk/config.example.json`, `nix/**`, `clients/**/*.example`, docs, and tests) must use placeholder values such as `example.com`, `123456789012`, `Z00000000000000000000`, `ami-0123456789abcdef0`, `vc-000000`, and `admin@example.com`.
- **Gitignore enforcement:** Real deployment configuration (`cdk/config.json`, `cdk/config.staging.json`, `cdk.context.json`, local `.secrets/` staging directories including `.secrets/clients/`, and `cdk.out/`) must remain gitignored and verified before staging or committing.
- **Pre-commit and CI guards:** Install the repository pre-commit hook (`scripts/install-hooks.sh`) before making commits. Every PR must pass CI secret scanning (`gitleaks`), privacy placeholder checks, Nix checks (`nix fmt -- --check`, `statix check`, `deadnix`, `nix flake check`), lint/syntax validation, and CDK synthesis/tests.

## 3. Git Workflow: Trunk-Based Development and Pull Requests

- **Trunk-based strategy:** `main` is the single long-lived trunk and must remain green and deployable at all times.
- **Pull Requests required for all changes:** Never push directly to `main` moving forward. All work must happen on short-lived topic branches branched from `main` (for example, `feat/cdk-networking`, `fix/nftables-wg-forward`, `docs/restore-runbook`) and be merged into `main` via a GitHub Pull Request.
- **Conventional atomic commits:**
  - Every commit must be atomic: one coherent, self-contained logical change that passes all applicable checks on its own.
  - Every commit subject must follow the Conventional Commits specification: `<type>(<scope>): <imperative summary>` (allowed types: `feat`, `fix`, `sec`, `docs`, `refactor`, `test`, `build`, `ci`, `chore`).
- **Conventional Pull Requests:**
  - Every Pull Request title must follow the Conventional Commits format (`<type>(<scope>): <summary>`).
  - Every Pull Request description must state what changed, how it was verified, and confirm that no secrets or environment-identifying values are included.

## 4. Canonical Naming and Runtime Conventions

- **Project & Host identifiers:** Project `wychhollow` (stacks `WychHollowStack`, `WychHollowReplicaStack`, `WychHollowHealthStack`; role `EC2-WychHollow-Role`; SSM prefixes `/wychhollow/secrets/*` and `/wychhollow/deploy/*`; CloudWatch namespace `WychHollow`); host name **`wych`** (`networking.hostName = "wych"`, `nftables` table `inet wych`, CloudWatch alarms `wych-*`, ntfy titles, WireGuard peer comments, and Rust host binary `wych`).
- **S3 bucket prefix:** Bucket names use a non-identifying `bucketPrefix` from `cdk/config.json` (e.g. `vc-000000` in examples) instead of the domain name, avoiding dotted bucket TLS issues and domain exposure.
- **Host OS, Theme & Service Runtime (`ADR-0020`, `ADR-0021`):** The host runs **NixOS** defined by `flake.nix` / `flake.lock` (pinned to stable `nixos-26.11`), built and signed in CI, pushed to `${bucketPrefix}-nix-cache`, and activated via SSM `Selfhost-Switch`. All 9 host services run as native systemd-sandboxed NixOS modules (`systemd-analyze security <= 4.0`, `NFR-SEC-007`) with zero OCI containers required. Every themed surface derives strictly from `theme/palette.json` in the pinned `github:vixygrey/vixygrey-linux-setup` flake input (zero hard-coded hex colors in `nix/`).
- **Flake & Update Policy:** `system.autoUpgrade` stays disabled. Pin `nixpkgs` to the current stable branch in `flake.lock`; single-package version bumps use explicit documented overlays in `nix/pkgs/`. Updates arrive via weekly scheduled `flake.lock` PRs (or immediate advisory PRs) and Renovate PRs for CDK/Actions/Rust deps.
- **Required Nix & Rust Tooling Checks:** Every change under `flake.nix` or `nix/` must pass `nix fmt -- --check` (`nixfmt`), `statix check`, `deadnix`, `nix flake check`, and the CI `soft-serve` `pre-receive` hook test; `agent/` (`wych`) must pass `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`, `cargo deny check`, and `cargo audit`.
- **Voice and artwork:** Follow [`assets/BRAND.md`](./assets/BRAND.md). Folklore belongs in artwork, headings, and introductions only; instructions, alerts, error pages, runbooks, logs, and machine-readable output stay literal. Regenerate `assets/wychhollow-social.png` from `assets/wychhollow-masthead.svg` whenever the masthead changes.

## 5. Specification Precedence and Architecture Reference Map

When documents overlap, precedence is strictly defined as follows:

1. **[`specs/design.md`](./specs/design.md)** is **normative for implementation** (exact CDK constructs, IAM policies, NixOS modules, `nftables` ruleset, deploy pipeline, and operational scripts).
2. **[`specs/requirements.md`](./specs/requirements.md)** is **normative for acceptance criteria** (functional `FR-*`, non-functional/security/privacy `NFR-*`, and traceability).
3. **[`specs/adr/README.md`](./specs/adr/README.md)** records immutable architectural decisions (`ADR-0001` through `ADR-0021`) and dated empirical `Outcome` addenda.
4. **[`specs/tasks.md`](./specs/tasks.md)** tracks the phased execution order.
5. **[`OVERVIEW.md`](./OVERVIEW.md)** is **high-level narrative context**. Do not duplicate low-level paths, config keys, or package versions into `OVERVIEW.md`.
