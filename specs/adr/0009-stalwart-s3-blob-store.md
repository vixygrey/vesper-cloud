# ADR-0009: Stalwart stores message bodies in S3 from day one

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D9
- **Related:** OVERVIEW §4.4, §6.1, §9

## Context

Mail grows steadily, and attachments dominate. On EBS it competes for the 40 GB data volume and is only protected by nightly backups.

## Decision

- New bucket **`<domain>-mail-blobs`**: private, SSE-S3, versioned, noncurrent versions expire after 30 days, incomplete multipart uploads aborted after 7 days.
- Stalwart's **blob store** points at this bucket. Its metadata/index store stays in RocksDB on `/srv/stalwart` and is backed up nightly through Stalwart's export.
- The instance role gets read/write on the bucket; the explicit deny on version purge applies to it too.
- If Stalwart's S3 store can't use the instance profile, a scoped IAM user `stalwart-s3` is created (key in SSM).

## Alternatives considered

| Option | For | Against |
|---|---|---|
| EBS for v1, migrate later | Simplest start | Grows the data volume; a migration later |

## Consequences

- Mail storage scales cheaply and gets S3 versioning.
- A small latency cost when fetching message bodies.
- Restore needs both the index export and the bucket, and they must match. The restore runbook covers this.
