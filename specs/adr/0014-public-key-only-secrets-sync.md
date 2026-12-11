# ADR-0014: Secrets sync over public SSH with key-only authentication

- **Status:** Superseded by [ADR-0021](0021-services-vpn-only-and-theme.md) (all Git hosting including secrets sync is VPN-only via `soft-serve` on `10.8.0.1:22`)
- **Date:** 2026-12-10
- **Decision ID:** D14
- **Related:** OVERVIEW §6.2

## Context

Devices push and pull the secrets repo over Git/SSH. The server only ever stores ciphertext. Restricting sync to the VPN would stop sync whenever the tunnel is down, and Forgejo's public SSH port is shared by every repo.

## Decision

- The secrets repo is reachable over **public SSH on port 22, key-only**.
- **One SSH key per device**, with write access to the secrets repo only.
- The default branch is protected against force-push and deletion; signed commits are optional.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| VPN-only | One less public path to the repo | Sync fails when WireGuard is off; needs per-repo network restrictions in Forgejo |

## Consequences

- Devices sync anywhere.
- A compromised device can add commits but can't rewrite history. Device clones and restic restore anything else.
- Rotating the master key means re-encrypting, rewriting history and re-cloning everywhere, because Git keeps every past ciphertext.
