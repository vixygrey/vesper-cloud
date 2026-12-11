# Runbook: Desktop `rclone crypt` Sync (`bisync`) and On-Demand Media Mount

- **Traces:** `FR-CLIENT-001`, `NFR-SEC-006`, [ADR-0019](../../specs/adr/0019-file-storage-rclone-s3.md), [SDS §4.11](../../specs/design.md)
- **Templates:** [rclone.conf.example](../../clients/desktop/rclone.conf.example), [rclone-bisync.service.example](../../clients/desktop/rclone-bisync.service.example), [rclone-bisync.timer.example](../../clients/desktop/rclone-bisync.timer.example)

## Layout in `<bucket-prefix>-drive`

| Remote Prefix | Local Path | Sync Mode |
|---|---|---|
| `drive-crypt:docs` | `~/Documents` | Scheduled two-way `rclone bisync` every 10 minutes |
| `drive-crypt:media` | `~/Media` (on-demand mount) | **Not synced.** Uploaded once; streamed via `rclone mount --vfs-cache-mode full` or ad-hoc `rclone copy` |

---

## 1. Prerequisites

1. Deploy `VixygreyServerStack` and `VixygreyServerReplicaStack` (`<bucket-prefix>-drive` with day-0 `INTELLIGENT_TIERING` + CRR to `us-east-2`).
2. Assign your IAM Identity Center user the **`DriveSync`** permission set (`clients/desktop/drive-sync-permission-set.json` if Identity Center lives in a separate management account).
3. Configure `~/.aws/config` with `[profile vixygrey-drive]` and sign in:
   ```bash
   aws sso login --profile vixygrey-drive
   aws sts get-caller-identity --profile vixygrey-drive
   ```
4. Install `rclone >= v1.76.1` and create `~/.config/rclone/rclone.conf` (mode `0600`) from [rclone.conf.example](../../clients/desktop/rclone.conf.example) using escrowed keys ([crypt-key-escrow.md](./crypt-key-escrow.md)).
5. Save your revocable write-only **`desktop`** ntfy token (from your secret manager, matching SSM `/vixygrey-server/secrets/ntfy/desktop_token`) to:
   ```bash
   install -d -m 700 ~/.config/vixygrey-server
   printf '%s' "<desktop-ntfy-token>" > ~/.config/vixygrey-server/ntfy-desktop-token
   chmod 600 ~/.config/vixygrey-server/ntfy-desktop-token
   ```

---

## 2. One-Time Initial `--resync`

`bisync` requires `--check-access` sentinel files (`RCLONE_TEST`) on **both** the local directory and the encrypted remote so an unmounted filesystem or empty bucket can never wipe your documents.

1. Create the sentinel file locally and upload it to `drive-crypt:docs`:
   ```bash
   mkdir -p ~/Documents
   printf 'vixygrey-drive-sentinel\n' > ~/Documents/RCLONE_TEST
   rclone copyto ~/Documents/RCLONE_TEST drive-crypt:docs/RCLONE_TEST
   rclone ls drive-crypt:docs
   ```
2. Run a **dry-run** initial resync first and inspect every planned transfer:
   ```bash
   rclone bisync ~/Documents drive-crypt:docs \
     --resync \
     --dry-run \
     --check-access \
     --max-delete 10 \
     --resilient \
     --recover \
     --conflict-resolve none \
     --conflict-loser num \
     --verbose
   ```
3. If the dry-run matches expectations, run the one-time `--resync`:
   ```bash
   rclone bisync ~/Documents drive-crypt:docs \
     --resync \
     --check-access \
     --max-delete 10 \
     --resilient \
     --recover \
     --conflict-resolve none \
     --conflict-loser num \
     --verbose
   ```
4. Verify a normal incremental run succeeds with zero changes:
   ```bash
   rclone bisync ~/Documents drive-crypt:docs \
     --check-access \
     --max-delete 10 \
     --resilient \
     --recover \
     --conflict-resolve none \
     --conflict-loser num
   ```

---

## 3. Enable the 10-Minute Scheduler

### Linux (User systemd Timer)

```bash
mkdir -p ~/.config/systemd/user
cp clients/desktop/rclone-bisync.service.example ~/.config/systemd/user/rclone-bisync.service
cp clients/desktop/rclone-bisync.timer.example ~/.config/systemd/user/rclone-bisync.timer
# Edit ~/.config/systemd/user/rclone-bisync.service to replace example.com with your domain
systemctl --user daemon-reload
systemctl --user enable --now rclone-bisync.timer
systemctl --user status rclone-bisync.timer
```

Test failure alerting once by temporarily pointing `rclone-bisync.service` at a bad remote or forcing a failure, and confirm the high-priority `bat` alert arrives on your phone's ntfy `/alerts` subscription.

### macOS (`launchd` User Agent)

Create `~/Library/LaunchAgents/com.vixygrey.rclone-bisync.plist` with `StartInterval = 600` invoking a small wrapper script that runs the same `rclone bisync` flags and posts to `https://ntfy.example.com/alerts` with `~/.config/vixygrey-server/ntfy-desktop-token` on non-zero exit, then load with:

```bash
launchctl load -w ~/Library/LaunchAgents/com.vixygrey.rclone-bisync.plist
```

---

## 4. On-Demand Media Upload and Mount (`drive-crypt:media`)

Media is intentionally **excluded** from `bisync`.

Upload a movie or large media directory once:

```bash
rclone copy /path/to/video.mkv drive-crypt:media/movies/ --progress
```

Mount on demand with full VFS caching:

```bash
mkdir -p ~/Media
rclone mount drive-crypt:media ~/Media \
  --vfs-cache-mode full \
  --vfs-cache-max-size 4G \
  --vfs-read-chunk-size 32M \
  --daemon
```

> **Egress budget note:** Streaming video directly from S3 over the internet counts against AWS's **100 GB/month** free internet data-transfer-out tier. Monitor the `MonthlyDataTransferOutBudget` alerts (`70 GB` and `90 GB`).

Unmount cleanly when finished:

```bash
fusermount -u ~/Media   # Linux
# or: umount ~/Media    # macOS
```

---

## 5. Handling Conflicts, `--max-delete` Trips, and SSO Fallback

- **File conflicts (`--conflict-resolve none`):** `bisync` preserves both versions with `.conflict1` / `.conflict2` suffixes. Reconcile manually and delete the unwanted copy.
- **`--max-delete 10` safety trip:** If more than 10% of files were legitimately deleted, inspect logs (`journalctl --user -u rclone-bisync.service -n 100`), confirm the deletions were intentional, and run one manual `bisync` with `--force`.
- **SSO profile fallback:** If an older `rclone` build or non-standard shell cannot read IAM Identity Center SSO profiles via `env_auth = true`, export short-lived environment credentials first:
  ```bash
  eval "$(aws configure export-credentials --profile vixygrey-drive --format env)"
  rclone ls drive-crypt:docs
  ```
