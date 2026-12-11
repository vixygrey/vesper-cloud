# Repository Instructions (`vixygrey-server-setup`)

## 1. Core Mandate: Security, Privacy, and Engineering Integrity

- **Privacy and security are the #1 priority at all times.** Every architectural decision, IAM policy, firewall rule, container configuration, and script must default to least privilege, defense in depth, and strict isolation.
- **Do it right the first time, regardless of effort.** Implement complete, root-cause, production-grade solutions.
- **No hacks or workarounds.** Do not introduce temporary shims, permissive firewall/IAM fallbacks, disabled security checks, hardcoded overrides, or "fix later" shortcuts. If a component requires extra engineering to work cleanly under strict security constraints (such as IMDSv2 hop limits, rootful Quadlet capability dropping, or split-horizon DNS), build the proper solution immediately.

## 2. Public Repository Anonymity and Secret Hygiene

This repository is **public**. Nothing committed to Git, included in commit messages, or written into Pull Requests may ever compromise the safety, security, or privacy of the live self-hosted cloud and gateway:

- **Zero secrets or keys:** Never commit private keys, WireGuard keys, restic passwords, tokens, SMTP credentials, or SSM parameter values. All secrets are generated locally into gitignored paths or seeded directly into AWS SSM Parameter Store (`/vixygrey-server/*` `SecureString`).
- **Zero environment-identifying data:** Never commit real domain names, real AWS account IDs, Elastic IP addresses, Route 53 Hosted Zone IDs, personal email addresses, or private client device identifiers.
- **Sanitized examples only:** Tracked configuration templates and examples (`cdk/config.example.json`, `host/**/*.tmpl`, `clients/**/*.example`, docs, and tests) must use placeholder values such as `example.com`, `123456789012`, `Z00000000000000000000`, `vg-000000`, and `admin@example.com`.
- **Gitignore enforcement:** Real deployment configuration (`cdk/config.json`, `cdk/config.staging.json`, `cdk.context.json`, local `.secrets/` staging directories including `.secrets/clients/`, and `cdk.out/`) must remain gitignored and verified before staging or committing.
- **Pre-commit and CI guards:** Install the repository pre-commit hook (`scripts/install-hooks.sh`) before making commits. Every PR must pass CI secret scanning (`gitleaks`), privacy placeholder checks, lint/syntax validation, and CDK synthesis/tests.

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

- **Project identifier:** `vixygrey-server` across stack names (`VixygreyServerStack`, `VixygreyServerReplicaStack`), IAM role (`EC2-VixygreyServer-Role`), SSM parameter prefix (`/vixygrey-server/*`), host paths (`/opt/vixygrey-server`, `/etc/vixygrey-server`), nftables table (`inet vixygrey_server`), and CloudWatch namespace (`VixygreyServer`).
- **S3 bucket prefix:** Bucket names use a non-identifying `bucketPrefix` from `cdk/config.json` (e.g. `vg-000000` in examples) instead of the domain name, avoiding dotted bucket TLS issues and domain exposure.
- **Container runtime:** Rootful **Podman** (Ubuntu 24.04 Podman 4.9) managed exclusively by systemd Quadlets (`.container`, `.network`). Never use Docker, `docker-compose`, or Docker CLI assumptions in host scripts, configs, or runbooks.
- **Image pinning:** All container images are pinned to exact versions plus `@sha256:<digest>` and updated through Renovate Pull Requests (see [`ADR-0017`](./specs/adr/0017-pinned-image-digests-via-renovate.md)). `podman-auto-update` stays disabled.

## 5. Specification Precedence and Architecture Reference Map

When documents overlap, precedence is strictly defined as follows:

1. **[`specs/design.md`](./specs/design.md)** is **normative for implementation** (exact CDK constructs, IAM policies, `bootstrap.sh`, `nftables` ruleset, Quadlet units, image versions, and operational scripts).
2. **[`specs/requirements.md`](./specs/requirements.md)** is **normative for acceptance criteria** (functional `FR-*`, non-functional/security/privacy `NFR-*`, and traceability).
3. **[`specs/adr/README.md`](./specs/adr/README.md)** records immutable architectural decisions (`ADR-0001` through `ADR-0017`) and dated empirical `Outcome` addenda.
4. **[`specs/tasks.md`](./specs/tasks.md)** tracks the phased execution order (`Phase 0.5` through `Phase 5`).
5. **[`OVERVIEW.md`](./OVERVIEW.md)** is **high-level narrative context**. Do not duplicate low-level paths, config keys, or image versions into `OVERVIEW.md`.
