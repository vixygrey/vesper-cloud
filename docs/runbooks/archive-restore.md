# Runbook: Cold Archive Upload and Glacier Deep Archive Restore

- **Traces:** `FR-STORAGE-005`, `FR-CLIENT-001`, `NFR-SEC-006`, [ADR-0019](../../specs/adr/0019-file-storage-rclone-s3.md), [SDS §2.4 & §4.11](../../specs/design.md)
- **Bucket:** `<bucket-prefix>-archive` (S3 Glacier Deep Archive, SSE-S3, versioned, **S3 Object Lock `GOVERNANCE` 365 days**, desktop-only via `ArchiveWrite`)

## Important Cost and Immutability Rules

1. **Write once, zip first:** Combine old project folders into `.tar.zst` or `.zip` archives before uploading. Deep Archive charges a **180-day minimum storage duration** and per-object overhead.
2. **Immutable for 365 days:** Object Lock in `GOVERNANCE` mode prevents deletion or overwrite for 365 days, and the `ArchiveWrite` permission set explicitly denies `s3:DeleteObject*`, `s3:PutObjectRetention`, and `s3:BypassGovernanceRetention`.
3. **No replication by default:** Deep Archive already stores objects durably across multiple AZs; unlike `<bucket-prefix>-drive`, the archive bucket is not cross-region replicated (`ADR-0019`).
4. **Checksum headers required by Object Lock:** S3 Object Lock buckets reject `PutObject` requests that omit `Content-MD5` or `x-amz-checksum-*` headers. Always run the single-part and multipart smoke test below after initial setup.

---

## 1. Prerequisites

1. Assign your desktop IAM Identity Center user the **`ArchiveWrite`** permission set (`clients/desktop/archive-write-permission-set.json` for separate-account Identity Center).
2. Sign in on the desktop (phone never gets archive access):
   ```bash
   aws sso login --profile wychhollow-archive
   ```
3. Verify `[archive-s3]` and `[archive-crypt]` in `~/.config/rclone/rclone.conf` (mode `0600`) use an **independent** password + salt from `drive-crypt` ([crypt-key-escrow.md](./crypt-key-escrow.md)).

---

## 2. Initial Object Lock Smoke Test (Single-Part AND Multipart)

Verify that your installed `rclone` (`>= v1.76.1`) sends S3 checksum headers accepted by Object Lock for **both** single-part uploads (`< 5 MiB`) and multipart uploads (`> 5 MiB`, e.g. `12 MiB` with `--s3-chunk-size 5M`):

```bash
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

# 1. Single-part payload (1 MiB)
dd if=/dev/urandom of="$TMPDIR/smoke-single-1m.bin" bs=1M count=1 status=none
# 2. Multipart payload (12 MiB -> 3 parts at 5 MiB chunk size)
dd if=/dev/urandom of="$TMPDIR/smoke-multipart-12m.bin" bs=1M count=12 status=none

rclone copy "$TMPDIR/smoke-single-1m.bin" archive-crypt:_smoke/ \
  --s3-storage-class DEEP_ARCHIVE \
  --verbose

rclone copy "$TMPDIR/smoke-multipart-12m.bin" archive-crypt:_smoke/ \
  --s3-storage-class DEEP_ARCHIVE \
  --s3-chunk-size 5M \
  --s3-upload-cutoff 5M \
  --verbose

# Verify both encrypted objects appear with DEEP_ARCHIVE storage class
rclone lsjson archive-crypt:_smoke/ | jq '.[] | {Name, Size, Tier}'
```

Expected result:
- Both `rclone copy` calls exit `0` with no `InvalidRequest: Content-MD5 OR x-amz-checksum-* HTTP header is required for Put Object requests with Object Lock parameters` error.
- `rclone lsjson` reports `"Tier": "DEEP_ARCHIVE"` for both files.
- Attempting `rclone deletefile archive-crypt:_smoke/smoke-single-1m.bin` fails with `AccessDenied` (proving `ArchiveWrite`'s explicit deny and Object Lock enforcement).

---

## 3. Uploading a Real Project Archive

1. Package and checksum locally:
   ```bash
   tar --zstd -cf project-2026.tar.zst /path/to/old-project/
   sha256sum project-2026.tar.zst > project-2026.tar.zst.sha256
   ```
2. Upload encrypted to Deep Archive:
   ```bash
   rclone copy project-2026.tar.zst archive-crypt:projects/2026/ \
     --s3-storage-class DEEP_ARCHIVE \
     --progress
   rclone copy project-2026.tar.zst.sha256 archive-crypt:projects/2026/ \
     --s3-storage-class DEEP_ARCHIVE
   ```
3. Confirm both objects are listed in `archive-crypt:projects/2026/`:
   ```bash
   rclone ls archive-crypt:projects/2026/
   ```

---

## 4. Restoring from Glacier Deep Archive

Direct `rclone copy` fails while objects are archived in `DEEP_ARCHIVE`. Initiate an S3 Glacier restore first:

1. **Initiate restore** (`Standard` takes ~12 hours; `Bulk` is cheaper and takes ~48 hours; `lifetime=7` keeps the thawed copy readable for 7 days):
   ```bash
   rclone backend restore archive-crypt:projects/2026/project-2026.tar.zst \
     -o lifetime=7 \
     -o priority=Standard
   ```
   To restore an entire directory prefix:
   ```bash
   rclone backend restore archive-crypt:projects/2026/ \
     -o lifetime=7 \
     -o priority=Standard
   ```
2. **Check thaw status:**
   ```bash
   rclone backend restore-status archive-crypt:projects/2026/
   ```
   Wait until `"Status": "RESTORED"` appears for the target object(s).
3. **Download and verify checksum:**
   ```bash
   rclone copy archive-crypt:projects/2026/project-2026.tar.zst ./restore/ --progress
   rclone copy archive-crypt:projects/2026/project-2026.tar.zst.sha256 ./restore/
   (cd ./restore && sha256sum -c project-2026.tar.zst.sha256)
   ```
4. **Extract:**
   ```bash
   tar --zstd -xf ./restore/project-2026.tar.zst -C ./restore/
   ```

---

## 5. Cleaning Up Aborted Multipart Uploads

The `ArchiveWrite` policy includes `s3:ListBucketMultipartUploads` and `s3:AbortMultipartUpload` (and the bucket lifecycle automatically aborts incomplete multipart uploads after 7 days). To inspect or clean up interrupted uploads manually:

```bash
rclone backend cleanup archive-s3:<bucket-prefix>-archive
```
