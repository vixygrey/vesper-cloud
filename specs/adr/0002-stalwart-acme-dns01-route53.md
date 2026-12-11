# ADR-0002: Stalwart obtains its own certificates with ACME DNS-01 on Route 53

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D2
- **Related:** OVERVIEW §4.5, §6.1

## Context

Stalwart serves SMTP submission (465/587) and IMAPS (993) directly, so it needs a certificate for `mail.<domain>`. Caddy owns ports 80 and 443, which rules out Stalwart completing HTTP-01 or TLS-ALPN-01 challenges. Stalwart's ACME client supports DNS-01 with Route 53 as a built-in provider.

## Decision

- Stalwart runs its own ACME client using **DNS-01 against the Route 53 hosted zone**.
- The instance role gets `route53:ChangeResourceRecordSets` limited by the condition keys `route53:ChangeResourceRecordSetsNormalizedRecordNames` (`_acme-challenge.*`) and `route53:ChangeResourceRecordSetsRecordTypes` (`TXT`), plus `route53:GetChange` and `route53:ListResourceRecordSets`.
- If Stalwart's Route 53 provider can't use the instance profile, a dedicated IAM user `stalwart-acme` with the same policy is created. Its key goes in SSM at `/selfhost/stalwart/acme_{key,secret}`.
- Stalwart's *automatic DNS management* stays **off**: CDK owns every other record.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Mount Caddy's certificates read-only into Stalwart | One ACME client; no extra AWS permission | Needs a file-watch unit to reload Stalwart; couples two services' lifecycles |
| Manual certificates | No automation to break | Renewal every 90 days by hand; outage risk |

## Consequences

- Renewal is self-contained in Stalwart and independent of Caddy.
- The host can write TXT records named `_acme-challenge.*` in the zone, and nothing else.
- Possibly one more scoped IAM key to store and rotate.
