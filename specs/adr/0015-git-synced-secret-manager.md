# ADR-0015: A Git-synced secret manager replaces Vaultwarden

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** —
- **Related:** OVERVIEW §6.2, §8.2

## Context

The brief planned Vaultwarden to replace Bitwarden. The owner is building their own password/secret manager that encrypts on the client and syncs over Git.

## Decision

- **Vaultwarden is removed** from the stack: no container, no `vault.<domain>` hostname, no admin page, no SMTP setup for it.
- **Forgejo is the sync remote**: a private repo holds the encrypted store.
- Forgejo's data is classed as the most valuable on the box, and its backup method reflects that.
- The restic password is kept in the secret manager and in an offline escrow. Every device clone can read it even when the server is gone.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Vaultwarden | Mature; works with official Bitwarden clients | A web service holding the vault server-side; doesn't fit the owner's own tooling |

## Consequences

- One fewer web service and admin surface.
- Phase 1 includes Forgejo, because secrets depend on it.
- The phone experience depends on the secret manager's clients ([ADR-0013](0013-phone-secrets-via-termux.md)).
