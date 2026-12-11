# ADR-0019: Replace SFTPGo and Syncthing with client-side encrypted rclone direct to S3, and add an archive bucket

- **Status:** Accepted *(amended by [ADR-0021](0021-services-vpn-only-and-theme.md): adds the client-side Atuin encryption key to the offline escrow runbook alongside `rclone crypt` and `rustic`/`restic` keys)*
- **Date:** 2026-12-11
- **Decision ID:** -
- **Related:** ADR-0004, ADR-0012, ADR-0013, ADR-0015, ADR-0018; `FR-STORAGE-003`, `FR-STORAGE-004`, `FR-STORAGE-005`, `FR-CLIENT-001`, `NFR-RES-001`, `NFR-SEC-006`; SDS §2.4, §2.10, §4, §5; OVERVIEW §4.4, §4.5, §6, §9, §13, §15, §16

## Context

The initial design provisioned SFTPGo (backed by `<bucket-prefix>-cloud-drive`) for cloud files and Syncthing 2.x (VPN-bound on `10.8.0.1`) for device sync. Re-evaluating actual personal requirements clarified three realities:

1. **Content profile:** Three distinct workloads exist:
   - **Documents:** Two-way synced on desktop, accessed on demand from the phone.
   - **Occasional movies/video:** Uploaded once and streamed or copied on demand (not two-way synced).
   - **Old zipped work and project backups:** Write-once cold archives restored rarely (hours of retrieval latency acceptable).
2. **Explicit non-goals:** Neither sharing files with third parties nor a browser file manager is needed.
3. **Privacy and attack-surface preference:** Eliminating server-side file daemons removes ~320 MB of host memory pressure, drops the public `files.<domain>` endpoint, removes drive bucket permissions from the EC2 instance role entirely, and enables zero-knowledge client-side encryption so neither the EC2 host nor AWS can read filenames or contents.

Note on numbering: `ADR-0017` (digest-pinned updates via Renovate) and `ADR-0018` (Rust tooling policy) were already accepted, so this decision is recorded as `ADR-0019` and its companion device-security requirement as `NFR-SEC-006`.

## Decision

### 1. Remove SFTPGo and Syncthing completely
- Remove SFTPGo and Syncthing from the EC2 host (Quadlet units, `files.<domain>` reverse proxy site and DNS/Blocky entry, `10.8.0.1:8384`/`22000` publish rules, SQLite dump entries, `/srv/{sftpgo,syncthing}`, SFTPGo SSM secrets and Stalwart app account).
- Remove drive bucket read/write/list/deny permissions from `EC2-VixygreyServer-Role`. The EC2 host holds zero access to either the drive or archive buckets.
- Update `ADR-0018` Criterion 4 (Ferron PoC) to drop SFTPGo uploads while retaining Ente uploads.

### 2. Provision direct-to-S3 Drive, Drive Replica, and Object-Lock Archive buckets
- **`<bucket-prefix>-drive` (`us-west-2`, `StorageConstruct`):**
  - Private (`BLOCK_ALL`), SSE-S3, `enforceSSL`, versioned, `RemovalPolicy.RETAIN`, no CORS.
  - Lifecycle: transition current objects to `INTELLIGENT_TIERING` at day 0 (objects >= 128 KB automatically tier down; small documents stay in the frequent tier), expire noncurrent versions after 30 days, abort incomplete multipart uploads after 7 days.
  - Layout: `docs/` (two-way synced documents) and `media/` (streamed/copied on demand, excluded from bisync).
- **`<bucket-prefix>-drive-replica` (`us-east-2`, `ReplicaStack`, extending `ADR-0012`):**
  - Versioned, SSE-S3, `BLOCK_ALL`, `enforceSSL`, `RemovalPolicy.RETAIN`, expires noncurrent versions after 90 days.
  - Replicated via an S3 service role with delete-marker replication **disabled** and destination storage class `INTELLIGENT_TIERING`.
  - Neither the EC2 instance role nor device permission sets have access to the replica bucket.
- **`<bucket-prefix>-archive` (`us-west-2`, `StorageConstruct`):**
  - Private (`BLOCK_ALL`), SSE-S3, `enforceSSL`, versioned, `RemovalPolicy.RETAIN`.
  - **S3 Object Lock** enabled at bucket creation time (`objectLockEnabled: true`, `objectLockDefaultRetention: ObjectLockRetention.governance(Duration.days(365))`) so archives cannot be deleted or overwritten even by the operator's routine credentials.
  - Objects uploaded directly with `--s3-storage-class DEEP_ARCHIVE` (180-day minimum billing, multi-hour restore).
  - Lifecycle: expire noncurrent versions after the retention period ends (366+ days); abort incomplete multipart uploads after 7 days.
  - No cross-region replication by default (conscious tradeoff: Deep Archive already spans multiple AZs and archive contents are cold snapshots; revisit if regional archive replication is ever desired).

### 3. Device identity and least-privilege access (`NFR-SEC-006`)
- **Desktop (IAM Identity Center permission sets alongside `BedrockInvoke` from `ADR-0004`):**
  - `DriveSync`: allows `s3:ListBucket`, `GetObject`, `PutObject`, `DeleteObject`, `AbortMultipartUpload`, `ListBucketMultipartUploads` on `<bucket-prefix>-drive` only; explicitly denies `s3:DeleteObjectVersion`, `s3:PutBucket*`, `s3:PutLifecycleConfiguration`, and `s3:PutBucketVersioning`.
  - `ArchiveWrite`: allows `s3:ListBucket`, `PutObject`, `GetObject`, `RestoreObject`, `AbortMultipartUpload` on `<bucket-prefix>-archive` only; explicitly denies `s3:DeleteObject*`, `s3:PutObjectRetention`, `s3:BypassGovernanceRetention`, and `s3:PutBucket*`.
  - Verified against `rclone v1.76.1` (AWS SDK for Go v2): setting `env_auth = true` and `profile = <sso-profile>` reads IAM Identity Center SSO profiles natively from `~/.aws/config` (with `aws configure export-credentials` documented as a fallback if needed).
- **Phone (Termux + rclone, aligned with `ADR-0013`):**
  - **Preferred:** IAM Identity Center device-code login (`aws sso login --use-device-code`) with `DriveSync`.
  - **Documented fallback:** Dedicated IAM user `vixygrey-server-phone-drive` scoped strictly to the `DriveSync` policy (no archive access, no replica access). Access key stored only in the phone's secret manager entry, rotated every 90 days, and revoked in the lost-device runbook.
  - The phone never receives archive bucket access.

### 4. Client-side encryption (`rclone crypt`) and key custody
- Configure **two independent crypt remotes** with distinct keys:
  - `drive-crypt` wrapping `<bucket-prefix>-drive`
  - `archive-crypt` wrapping `<bucket-prefix>-archive`
- Both use `filename_encryption = standard`, `directory_name_encryption = true`, and both a strong password (`password`) and salt (`password2`).
- S3 SSE-S3 remains enabled as defense-in-depth at rest.
- **Key custody:** Store both remote key pairs in the Git-synced secret manager (`ADR-0015`) AND in an offline physical/hardware escrow copy alongside the `rustic`/`restic` repository password. Never store crypt keys in AWS SSM Parameter Store or on the EC2 host.

### 5. Client sync, streaming, archive, and network path (`FR-CLIENT-001`)
- **Desktop documents:** Scheduled `rclone bisync` (every 10 minutes via user-level systemd timer or launchd) between local docs and `drive-crypt:docs` with `--check-access`, `--max-delete 10`, `--resilient`, `--recover`, and `--conflict-resolve none` (keeps both versions on conflict). Initial setup runs `--resync --dry-run` then `--resync`. Verified in `rclone v1.76.1` (`bisync` graduated out of beta with built-in lock files for safe scheduled runs). Desktop timer failures notify ntfy `/alerts` via a device-scoped token.
- **Desktop media:** Excluded from bisync; accessed via `rclone mount drive-crypt:media --vfs-cache-mode full` or ad-hoc `rclone copy`.
- **Desktop archives:** `rclone copy <archive.zip> archive-crypt:<path> --s3-storage-class DEEP_ARCHIVE`; restored via `rclone backend restore` followed by `rclone copy` once thawed.
- **Phone:** On-demand `rclone copy` / `rclone ls` against `drive-crypt:` inside Termux (no background sync, no archive access).
- **Network path:** Devices connect directly to S3 over HTTPS (TLS + `rclone crypt`), not through WireGuard. S3 egress counts against the 100 GB/month AWS free internet transfer tier; video streaming is the main egress driver and stays guarded by the data-transfer-out budget.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Keep SFTPGo on EC2 | Browser UI, WebDAV, share links | Server sees plaintext files; extra public attack surface (`files.`); ~128 MB RAM; sharing and browser UI are non-goals |
| Keep Syncthing on EC2 | Live P2P sync over WireGuard | Duplicates files onto the 40 GB `/srv` EBS volume; ~192 MB RAM; live P2P sync not needed |
| Ferro | Rust file server | No official `arm64` image; large single-maintainer codebase exposed publicly; revisit later |
| Hoodik | E2E encrypted drive | Non-commercial license; no WebDAV |
| Borg / borgmatic for archives | Deduplicated encrypted archives | No stable native S3 support in 1.x; Borg 2 still beta; poorly suited to Glacier Deep Archive |

## Consequences

- Host attack surface and memory footprint drop immediately (two fewer containers, ~320 MB RAM freed, no `files.<domain>` endpoint, zero drive/archive permissions on the EC2 instance role).
- Files and filenames are zero-knowledge end-to-end encrypted before leaving the device; server-side search, previews, and third-party sharing are intentionally unavailable.
- Losing `drive-crypt` or `archive-crypt` keys means permanent data loss; offline escrow is mandatory.
- Device-side scheduling (`bisync` timer), SSO session refresh, and lost-device revocation (Identity Center session or `phone-drive` fallback key) become first-class operational runbooks.
- Cross-region drive replication roughly doubles drive S3 storage cost plus per-GB replication transfer; Deep Archive restores require multi-hour Glacier thaw windows and carry a 180-day minimum storage duration.
