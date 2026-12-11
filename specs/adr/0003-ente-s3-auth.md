# ADR-0003: Ente authenticates to S3 with the instance role, falling back to a scoped IAM user

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D3
- **Related:** OVERVIEW §4.5

## Context

Ente's API server (museum) stores photos in `<domain>-ente-photos`. Its self-hosting documentation only shows a static access key and secret in `museum.yaml`. The project's principle is to avoid long-lived AWS keys on the server wherever an SDK can use the instance profile.

## Decision

- During Phase 4, test museum with **empty S3 credentials**, relying on the AWS SDK's default chain and the instance profile (IMDSv2, hop limit 2).
- If museum refuses or misbehaves, create IAM user `ente-s3` with read/write on `<domain>-ente-photos` only. Its key lives in SSM at `/selfhost/ente/s3_{key,secret}` and is rotated yearly.
- Record the outcome by amending this ADR.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Scoped IAM user from the start | Matches Ente's docs; predictable | A long-lived key on the server even if not needed |

## Consequences

- Phase 4 includes a short compatibility test.
- The worst case is one extra key, already covered by the secret-rotation runbook.
