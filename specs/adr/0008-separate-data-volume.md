# ADR-0008: App data lives on a separate EBS volume mounted at /srv

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D8
- **Related:** OVERVIEW §4.3, §10.2

## Context

All container data lives under `/srv`. Keeping it on the root volume ties data to the OS lifecycle, so an OS rebuild means a full restore.

## Decision

- **20 GB gp3 root** volume for the OS and container images.
- **40 GB gp3 data** volume, encrypted, mounted at `/srv`, with `RemovalPolicy.RETAIN` so it survives instance replacement.
- Bootstrap formats it only when it's empty.
- Data Lifecycle Manager snapshots the data volume daily and keeps 7.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Single 40 GB root volume | Simplest | OS rebuild means a full restic restore; can't snapshot data alone |

## Consequences

- An OS rebuild or instance replacement reattaches data in minutes.
- Costs about $1.60/month more for the extra 20 GB.
- Bootstrap needs careful "format only if empty" logic.
