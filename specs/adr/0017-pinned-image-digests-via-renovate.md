# ADR-0017: Pin exact container versions and SHA256 digests updated via Renovate PRs

- **Status:** Accepted *(amended by [ADR-0020](0020-nixos-host.md) and [ADR-0021](0021-services-vpn-only-and-theme.md): NixOS host packages/services update via weekly `flake.lock` PRs rather than container Quadlets or Ubuntu `unattended-upgrades`; Renovate remains active for CDK `npm`, GitHub Actions, and `agent/` Cargo deps, and digest pinning applies if any OCI container is ever added)*
- **Date:** 2026-12-11
- **Decision ID:** —
- **Related:** OVERVIEW §2 (P7), §6, §11; requirements.md NFR-SEC-003, NFR-OPS-001; design.md §4

## Context

The initial design combined stream-pinned image tags with daily `podman-auto-update.timer` pulls (`AutoUpdate=registry`). That creates two conflicts:

1. Many upstream images (such as Blocky, ntfy, SFTPGo, FreshRSS, Linkding, and Ente) publish exact version tags rather than floating major or minor stream tags, so `AutoUpdate=registry` either silently stops updating them or requires `:latest`, which breaks across major versions.
2. This repository enforces a trunk-based, PR-only workflow where every change to production infrastructure is reviewed and verified by CI before reaching `main`. Unattended container pulls on the host bypass version control, CI validation, and deterministic rollback.

## Decision

- Every Podman Quadlet `.container` unit pins an **exact release tag plus immutable SHA256 digest** (`<registry>/<image>:<exact-version>@sha256:<digest>`).
- **`AutoUpdate=registry` is omitted** from all Quadlets, and `podman-auto-update.timer` stays **disabled** on the host.
- **Renovate** (`renovate.json`) monitors Quadlet image references, `cdk/package.json`, and GitHub Actions workflows, opening conventional Pull Requests (`chore(deps): ...`) for updates.
- Updates land on the host only after CI passes, the PR is reviewed and merged to `main`, and the operator deploys the updated `host/` bundle via `cdk deploy` and SSM Run Command.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Floating stream tags + `podman-auto-update.timer` | Zero-touch patch updates | Doesn't work for projects without floating tags; bypasses Git/PR review; risky for stateful apps like Stalwart, Forgejo, Postgres, and Ente |
| Hybrid (Renovate for stateful apps, `AutoUpdate` for edge services) | Faster edge patching | Two update mechanisms to monitor and maintain; edge regressions (Caddy/Blocky) can still lock out admin access silently overnight |

## Consequences

- Every deployed container image is bit-for-bit reproducible from Git history.
- Supply-chain risk from mutable tag overwrites is eliminated by SHA256 digest pinning.
- Patching containers requires merging Renovate PRs and deploying the config bundle rather than happening silently overnight.
- `unattended-upgrades` continues to handle Ubuntu 24.04 host OS security patches on a scheduled reboot window outside the backup window.
