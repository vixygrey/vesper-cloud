# ADR-0012: Replicate the photo bucket to us-east-2 from day one

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D12
- **Related:** OVERVIEW §4.4, §9

## Context

Photos may exist nowhere else. Versioning protects against deletes and overwrites, but not against a regional event or an account-level mistake.

## Decision

- A second CDK stack in **us-east-2** owns `<domain>-ente-photos-replica`, which is versioned and expires noncurrent versions after 90 days.
- S3 replication on `ente-photos` uses an S3 service role, not the instance role.
- **Delete-marker replication is off**, so deletes on the primary don't reach the replica.
- The instance role has **no access** to the replica bucket.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| None at first | Cheaper | Single-region copy of irreplaceable data |

## Consequences

- Roughly doubles photo storage cost (about $3–4/month at 150 GB) plus a per-GB replication transfer fee.
- `cdk deploy --all` deploys two stacks.
- Restoring from the replica is a manual, documented procedure.
