# ADR-0010: Deploy in us-west-2 (Oregon)

- **Status:** Accepted
- **Date:** 2026-12-10
- **Decision ID:** D10
- **Related:** OVERVIEW §4

## Context

The stack needs Graviton instances, SES and Bedrock in or near the region. The owner is in the US Central time zone, where us-east-2, us-east-1 and us-west-2 are all low-latency.

## Decision

- Main stack, S3 buckets and the SES identity in **us-west-2**.
- The photo replica goes to **us-east-2** ([ADR-0012](0012-photo-cross-region-replication.md)).
- The desktop calls Bedrock through cross-region inference profiles. Model IDs are confirmed with `aws bedrock list-inference-profiles --region us-west-2` before building.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| us-east-2 (Ohio) | Closest; mature | Not chosen |
| us-east-1 (N. Virginia) | Widest service and model availability | Most often affected by large AWS incidents |

## Consequences

- SES SMTP endpoint: `email-smtp.us-west-2.amazonaws.com`.
- The replica is in a different region from the primary.
- A little more latency from the central US than the eastern regions.
