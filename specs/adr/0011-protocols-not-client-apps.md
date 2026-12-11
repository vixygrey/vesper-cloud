# ADR-0011: Document protocols and endpoints, not client apps

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D11
- **Related:** OVERVIEW §13

## Context

The brief named many desktop and mobile apps. Client choice is personal, changes often, and has nothing to do with how the server is built. Naming apps also invites licensing and maintenance questions that don't affect the server.

## Decision

- Desktop documentation lists each function with its **protocol and endpoint** (JMAP, CalDAV/CardDAV, WebDAV, Git over SSH, Google Reader API, ntfy, Bedrock) and names no apps.
- Mobile documentation names an app only where the server depends on it: **WireGuard**, **ntfy** (UnifiedPush distributor), **Ente Photos**, and **Termux** for the secret manager ([ADR-0013](0013-phone-secrets-via-termux.md)).

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Recommend specific clients | Faster setup for a newcomer | Docs go stale; mixes personal preference into the design |

## Consequences

- Docs stay accurate when clients change.
- `clients/` holds endpoint references and profiles, not app configs.
