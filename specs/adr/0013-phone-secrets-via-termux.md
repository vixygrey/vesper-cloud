# ADR-0013: The phone reaches the secret manager through Termux and its CLI

- **Status:** Accepted *(amended by [ADR-0021](0021-services-vpn-only-and-theme.md): phone authenticates as a dedicated VPN-only `soft-serve` device user scoped to secrets + Obsidian vault rather than Forgejo)*
- **Date:** 2026-12-10
- **Decision ID:** D13
- **Related:** OVERVIEW §6.2, §13.2

## Context

The secret manager ([ADR-0015](0015-git-synced-secret-manager.md)) syncs over Git, so the phone needs Git over SSH and local decryption. A native Android client doesn't exist yet.

## Decision

- The phone runs the secret manager's CLI inside **Termux**, with its **own SSH key** registered in Forgejo for the secrets repo only.
- A native client can replace Termux later; nothing on the server changes when that happens.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Desktop only for v1 | Nothing to set up on the phone | No secrets on the phone |
| Build a native Android client first | Autofill, biometrics | A whole app before the server is usable |

## Consequences

- Usable immediately, but no autofill.
- The phone's key can be revoked on its own if the phone is lost.
