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

## Outcome

### 2026-12-11: Replica Stack Scope Extension (ADR-0019)

Per [ADR-0019](0019-file-storage-rclone-s3.md), the `us-east-2` replica stack (`VixygreyServerReplicaStack`) now hosts **two** cross-region replica buckets using this same pattern (versioned, SSE-S3, `RETAIN`, 90-day noncurrent expiration, delete-marker replication off, inaccessible to the EC2 instance role and device permission sets):

1. `<bucket-prefix>-ente-photos-replica` (Ente encrypted photo objects)
2. `<bucket-prefix>-drive-replica` (client-encrypted `rclone crypt` drive objects, stored as `INTELLIGENT_TIERING`)
