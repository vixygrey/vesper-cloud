# Repository Instructions (`vixygrey-server-setup`)

## 1. Core Mandate: Security, Privacy, and Engineering Integrity

- **Privacy and security are the #1 priority at all times.** Every architectural decision, IAM policy, firewall rule, container configuration, and script must default to least privilege, defense in depth, and strict isolation.
- **Do it right the first time, regardless of effort.** Implement complete, root-cause, production-grade solutions.
- **No hacks or workarounds.** Do not introduce temporary shims, permissive firewall/IAM fallbacks, disabled security checks, hardcoded overrides, or "fix later" shortcuts. If a component requires extra engineering to work cleanly under strict security constraints (such as IMDSv2 hop limits, rootful Quadlet capability dropping, or split-horizon DNS), build the proper solution immediately.

## 2. Public Repository Anonymity and Secret Hygiene

This repository is **public**. Nothing committed to Git, included in commit messages, or written into Pull Requests may ever compromise the safety, security, or privacy of the live self-hosted cloud and gateway:

- **Zero secrets or keys:** Never commit private keys, WireGuard keys, restic passwords, tokens, SMTP credentials, or SSM parameter values. All secrets are generated locally into gitignored paths or seeded directly into AWS SSM Parameter Store (`/selfhost/*` `SecureString`).
- **Zero environment-identifying data:** Never commit real domain names, real AWS account IDs, Elastic IP addresses, Route 53 Hosted Zone IDs, personal email addresses, or private client device identifiers.
- **Sanitized examples only:** Tracked configuration templates and examples (`cdk/config.example.json`, `host/**/*.tmpl`, `clients/**/*.example`, docs, and tests) must use placeholder values such as `example.com`, `123456789012`, `Z00000000000000000000`, and `admin@example.com`.
- **Gitignore enforcement:** Real deployment configuration (`cdk/config.json`, rendered client `.conf` files, local `.secrets/` staging directories, and `cdk.out/`) must remain gitignored and verified before staging or committing.

## 3. Git Workflow: Trunk-Based Development and Pull Requests

- **Trunk-based strategy:** `main` is the single long-lived trunk and must remain green and deployable at all times.
- **Pull Requests required for all changes:** Never push directly to `main` moving forward. All work must happen on short-lived topic branches branched from `main` (for example, `feat/cdk-networking`, `fix/nftables-wg-forward`, `docs/restore-runbook`) and be merged into `main` via a GitHub Pull Request.
- **Conventional atomic commits:**
  - Every commit must be atomic: one coherent, self-contained logical change that passes all applicable checks on its own.
  - Every commit subject must follow the Conventional Commits specification: `<type>(<scope>): <imperative summary>` (allowed types: `feat`, `fix`, `sec`, `docs`, `refactor`, `test`, `build`, `ci`, `chore`).
- **Conventional Pull Requests:**
  - Every Pull Request title must follow the Conventional Commits format (`<type>(<scope>): <summary>`).
  - Every Pull Request description must state what changed, how it was verified, and confirm that no secrets or environment-identifying values are included.

## 4. Specification and Architecture Reference Map

Before implementing or modifying infrastructure or services, align with the specifications:

- [`OVERVIEW.md`](./OVERVIEW.md): System architecture, trust zones, service catalog, memory budget, and recovery model.
- [`specs/requirements.md`](./specs/requirements.md): Functional (`FR-*`) and non-functional/security (`NFR-*`) requirements and acceptance criteria.
- [`specs/design.md`](./specs/design.md): Detailed CDK construct contracts, IAM policies, `bootstrap.sh` pipeline, `nftables` ruleset, and Podman Quadlet specifications.
- [`specs/tasks.md`](./specs/tasks.md): Phased implementation plan (`Phase 1` through `Phase 5`).
- [`specs/adr/README.md`](./specs/adr/README.md): Architecture Decision Records (`ADR-0001` through `ADR-0016`).
