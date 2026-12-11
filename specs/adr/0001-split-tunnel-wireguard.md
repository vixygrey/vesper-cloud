# ADR-0001: Split-tunnel WireGuard with an on-demand full-tunnel profile

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D1
- **Related:** OVERVIEW §5.1, §18.1

## Context

Every device joins a WireGuard network (`10.8.0.0/24`) hosted on the EC2 server. The original brief implied all traffic would be tunnelled to replace a commercial VPN. Two facts shape the choice:

- Admin access no longer depends on tunnel mode. Split-horizon DNS on Blocky resolves service names to `10.8.0.1` for VPN clients ([ADR-0016](0016-split-horizon-dns-for-admin-access.md)), so admin paths work whether the tunnel is full or split.
- The server's egress IP belongs to AWS. A dedicated IP avoids being flagged for other people's behaviour, but strict services (streaming, some CDN bot checks) classify by network owner and still treat a data-center address as non-residential. Full-tunnel traffic also counts against the 100 GB/month free data-transfer-out allowance.

## Decision

- The desktop's default profile is **split tunnel**: `AllowedIPs = 10.8.0.0/24`, DNS `10.8.0.1`.
- A second **full-tunnel** profile (`AllowedIPs = 0.0.0.0/0`) is kept for untrusted networks and switched on by hand.
- The phone uses a full tunnel with per-app exclusions for video streaming and for apps that block AWS addresses.
- A **home exit node** is recorded as a future add-on (OVERVIEW §18.1): an always-on peer at home that roaming devices route internet traffic through, giving a residential egress IP.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Full tunnel always | Encrypts everything on every network | Every site sees an AWS address; more challenges and blocks; uses the egress allowance |
| Automatic switching by network | Protection without remembering to switch | Needs per-OS tooling to detect trusted networks; more moving parts |
| Home exit node now | Residential IP when roaming | Needs hardware at home; capped by home upload speed; no benefit at home |

## Consequences

- Day-to-day browsing on the desktop leaves from the local ISP, so it isn't protected by the tunnel on trusted networks.
- Two desktop profiles to maintain in `clients/desktop/`.
- Egress stays well inside the free allowance.
- The VPN is described as trusted-network egress plus DNS filtering, not anonymity.
