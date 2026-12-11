# ADR-0016: Split-horizon DNS gates admin access to the VPN

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** —
- **Related:** OVERVIEW §5.3, §5.4

## Context

The brief relied on Caddy's `remote_ip 10.8.0.0/24` matcher to make admin paths VPN-only. VPN clients resolving public DNS reach the Elastic IP, hairpin through AWS, and never present a `10.8.0.x` source, which locks the admin out. Split-tunnel clients present their home IP.

## Decision

- **Blocky** on `10.8.0.1:53` answers every service hostname with **`10.8.0.1`** for VPN clients; public resolvers return the Elastic IP.
- Caddy allowlists **public** paths per host and restricts everything else to `remote_ip 10.8.0.0/24`.
- The real perimeter is the **host nftables policy**, because the security group can't see inside the encrypted WireGuard traffic.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Separate admin hostnames with DNS-01 certificates | Clean separation | More certificates and DNS records; still needs split DNS for privacy |
| Admin UIs only on VPN-bound ports | No path rules | Not every app can split its admin listener |

## Consequences

- Admin access works with full and split tunnels.
- When the VPN is down, clients fall back to the public view and lose only admin access.
- Every new service needs a Blocky entry and a Caddy public-path allowlist.
