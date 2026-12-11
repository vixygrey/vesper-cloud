# ADR-0007: Forgejo Git SSH on public port 22; host SSH on the VPN address only

- **Status:** Superseded by [ADR-0021](0021-services-vpn-only-and-theme.md) (`soft-serve` runs VPN-only on `10.8.0.1:22`; host `sshd` moves to `10.8.0.1:2222`; public TCP `22` is removed from Security Group and `nftables`)
- **Date:** 2026-12-10
- **Decision ID:** D7
- **Related:** OVERVIEW §4.2, §5.2, §6

## Context

Host sshd listens only on `10.8.0.1:22`, which leaves public port 22 free. Forgejo's SSH was planned on 2222, which puts the port in every remote URL, including the secret manager's remote on every device.

## Decision

- Forgejo's container SSH is published on the instance's **private ENI address, port 22**. The security group and nftables allow TCP 22 from anywhere.
- Host sshd binds `10.8.0.1:22` only. The two don't conflict because they bind different addresses.
- Forgejo sets `SSH_PORT=22`. Remotes look like `git@git.<domain>:<user>/<repo>.git`.
- Authentication is key-only.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Keep 2222 | Less scanner noise | Port in every remote URL; some networks block non-standard ports |

## Consequences

- Clean remote URLs; works on networks that only allow common ports.
- Constant SSH scanning shows up in Forgejo's logs. It's harmless with key-only auth, but worth rate-limiting in nftables.
- A mistake that binds host sshd to `0.0.0.0` would now collide with Forgejo, so bootstrap must enforce `ListenAddress 10.8.0.1`.
