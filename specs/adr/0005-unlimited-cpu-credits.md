# ADR-0005: Run the t4g.medium in unlimited CPU credit mode with a surplus-charge alarm

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D5
- **Related:** OVERVIEW §4.3, §4.7

## Context

The t4g.medium is burstable. Load spikes come from nightly backups, Forgejo indexing, Ente uploads and container updates. In *standard* mode the instance throttles to baseline once credits run out; in *unlimited* mode it keeps full speed and bills surplus CPU time when the average stays above baseline.

## Decision

- The launch template sets **`creditSpecification: unlimited`**.
- A CloudWatch alarm on `CPUSurplusCreditsCharged` notifies the SNS topic that emails `alertEmail`.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Standard mode | Predictable bill | Services slow down during sustained load, which can stretch backups and make the web apps sluggish |

## Consequences

- No throttling surprises.
- Sustained high load costs money, but the alarm makes it visible quickly.
- If the alarm fires often, that's the signal to move to `t4g.large` (OVERVIEW §15.1).
