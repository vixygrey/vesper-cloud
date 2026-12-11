# ADR-0006: IPv4 only for v1

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D6
- **Related:** OVERVIEW §4.1, §18.1

## Context

The brief opened IPv6 in the security group, but the VPC, DNS records and services were all IPv4-only. A half-configured dual stack adds firewall surface without delivering reachability.

## Decision

- No IPv6 CIDR on the VPC, no AAAA records, no IPv6 security-group rules.
- WireGuard, Blocky and nftables are configured for IPv4.
- Dual-stack is listed as a future add-on.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Dual-stack from day one | Native IPv6 reachability | VPC block, AAAA records, IPv6 rules in SG, nftables, WireGuard and Blocky; more testing; doesn't remove the public IPv4 charge |

## Consequences

- One address family to reason about and test.
- IPv6-only networks can't reach the services directly. This is rare in practice.
