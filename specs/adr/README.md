# Architecture Decision Records

Each record captures one decision: the context, what was chosen, what was rejected and why, and what follows from it. Records are immutable once accepted, with one narrow exception: a dated `## Outcome` addendum section may be appended to record empirical test results anticipated by the decision (such as ADR-0003). To change a decision, add a new ADR that supersedes the old one and update the old one's status to `Superseded by ADR-NNNN`.

| ADR | Title | Decision ID | Status |
|---|---|---|---|
| [0001](0001-split-tunnel-wireguard.md) | Split-tunnel WireGuard with an on-demand full-tunnel profile | D1 | Accepted |
| [0002](0002-stalwart-acme-dns01-route53.md) | Stalwart obtains its own certificates with ACME DNS-01 on Route 53 | D2 | Accepted |
| [0003](0003-ente-s3-auth.md) | Ente authenticates to S3 with the instance role, falling back to a scoped IAM user | D3 | Accepted |
| [0004](0004-bedrock-via-desktop-sso.md) | Bedrock is called from the desktop using IAM Identity Center credentials | D4 | Accepted |
| [0005](0005-unlimited-cpu-credits.md) | Run the t4g.medium in unlimited CPU credit mode with a surplus-charge alarm | D5 | Accepted |
| [0006](0006-ipv4-only-v1.md) | IPv4 only for v1 | D6 | Accepted |
| [0007](0007-forgejo-ssh-port-22.md) | Forgejo Git SSH on public port 22; host SSH on the VPN address only | D7 | Superseded by ADR-0021 |
| [0008](0008-separate-data-volume.md) | App data lives on a separate EBS volume mounted at /srv | D8 | Accepted |
| [0009](0009-stalwart-s3-blob-store.md) | Stalwart stores message bodies in S3 from day one | D9 | Accepted |
| [0010](0010-region-us-west-2.md) | Deploy in us-west-2 (Oregon) | D10 | Accepted |
| [0011](0011-protocols-not-client-apps.md) | Document protocols and endpoints, not client apps | D11 | Accepted |
| [0012](0012-photo-cross-region-replication.md) | Replicate the photo bucket to us-east-2 from day one | D12 | Accepted |
| [0013](0013-phone-secrets-via-termux.md) | The phone reaches the secret manager through Termux and its CLI | D13 | Accepted *(amended by ADR-0021)* |
| [0014](0014-public-key-only-secrets-sync.md) | Secrets sync over public SSH with key-only authentication | D14 | Superseded by ADR-0021 |
| [0015](0015-git-synced-secret-manager.md) | A Git-synced secret manager replaces Vaultwarden | — | Accepted *(amended by ADR-0021)* |
| [0016](0016-split-horizon-dns-for-admin-access.md) | Split-horizon DNS gates admin access to the VPN | — | Accepted |
| [0017](0017-pinned-image-digests-via-renovate.md) | Pin exact container versions and SHA256 digests updated via Renovate PRs | — | Accepted *(amended by ADR-0020)* |
| [0018](0018-rust-tooling.md) | Prefer mature Rust components; adopt rustic and a Rust host agent; gate Ferron and youki | — | Accepted *(amended by ADR-0020)* |
| [0019](0019-file-storage-rclone-s3.md) | Replace SFTPGo and Syncthing with client-side encrypted rclone direct to S3, and add an archive bucket | — | Accepted *(amended by ADR-0021)* |
| [0020](0020-nixos-host.md) | NixOS host configured by a flake; AWS CDK for AWS resources; pull-based deploys from a CI-built binary cache | — | Accepted *(amended by ADR-0021)* |
| [0021](0021-services-vpn-only-and-theme.md) | Consolidate services, make everything but mail and ntfy VPN-only, add tasks, agent pushes, Atuin and weekly digest, and adopt Dracula-Sakura theme | — | Accepted |

Decision IDs refer to [`OVERVIEW.md` §18](../../OVERVIEW.md#18-decisions). ADR-0015 through ADR-0021 record decisions made outside the D-list: the Vaultwarden replacement, split-horizon DNS, digest-pinned image updates via Renovate, the Rust tooling policy, zero-knowledge file storage via `rclone crypt` direct to S3, migrating the host OS to a flake-defined NixOS system, and consolidating to VPN-only native services with the Dracula-Sakura (`vesperine`) theme.

## Template

```markdown
# ADR-NNNN: <title>

- **Status:** Proposed | Accepted | Superseded by ADR-NNNN
- **Date:** YYYY-MM-DD
- **Decision ID:** Dn or —
- **Related:** <overview sections>

## Context
## Decision
## Alternatives considered
## Consequences
```
