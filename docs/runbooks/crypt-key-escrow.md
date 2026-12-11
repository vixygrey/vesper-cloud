# Runbook: Offline Crypt, Atuin, and Backup Key Escrow

- **Traces:** `FR-CLIENT-001`, `NFR-SEC-006`, `NFR-BKP-001`, [ADR-0015](../../specs/adr/0015-git-synced-secret-manager.md), [ADR-0019](../../specs/adr/0019-file-storage-rclone-s3.md), [ADR-0021](../../specs/adr/0021-services-vpn-only-and-theme.md)
- **Criticality:** **Catastrophic data loss if lost.** Neither AWS nor `yozakura` can recover client-side encrypted keys.

## Keys Under Dual Custody

Every key below must exist in **both**:
1. Your **Git-synced secret manager** (primary day-to-day store, synced over WireGuard to `soft-serve`).
2. At least one **offline physical or hardware escrow copy** (sealed paper emergency sheet in a safe/lockbox and/or an offline encrypted hardware token stored separately from your laptop and phone).

| Key | Protects | Stored on `yozakura` or AWS SSM? | Impact if Lost |
|---|---|---|---|
| `drive-crypt` `password` + `password2` (salt) | `<bucket-prefix>-drive` and `<bucket-prefix>-drive-replica` | **Never** | Permanent loss of all encrypted Drive documents and media in S3 |
| `archive-crypt` `password` + `password2` (salt) | `<bucket-prefix>-archive` (Glacier Deep Archive) | **Never** | Permanent loss of all cold project archives |
| **Atuin** encryption key (`~/.local/share/atuin/key`) | End-to-end encrypted shell history synced via `atuin.example.com` | **Never** | Cannot decrypt synced shell history on a new device |
| `rustic` / `restic` repository password | `<bucket-prefix>-ec2-backups` (all host state, `soft-serve` repos, DB dumps, Stalwart backup) | SSM `/vixygrey-server/secrets/restic/password` (runtime only) | Cannot restore host backups if AWS account or SSM is inaccessible |
| Secret manager master passphrase / recovery key | The Git-synced secret manager vault itself | **Never** | Lockout from all stored credentials and crypt keys |

> **Never store `drive-crypt`, `archive-crypt`, or Atuin keys in AWS SSM Parameter Store, Git, `cdk/config.json`, or anywhere on `yozakura`.**

---

## 1. Initial Escrow Creation

### 1.1 Generate `drive-crypt` and `archive-crypt` Keypairs

Generate **four** independent high-entropy values (never reuse keys between Drive and Archive):

```bash
# Run on a trusted local workstation; avoid writing plaintext to shell history (leading space or unset HISTFILE)
unset HISTFILE
printf 'drive-crypt password:   %s\n' "$(openssl rand -base64 36)"
printf 'drive-crypt salt:       %s\n' "$(openssl rand -base64 36)"
printf 'archive-crypt password: %s\n' "$(openssl rand -base64 36)"
printf 'archive-crypt salt:     %s\n' "$(openssl rand -base64 36)"
```

1. Save all four plaintext values into your Git-synced secret manager immediately.
2. Obscure each value with `rclone obscure` strictly when populating local `~/.config/rclone/rclone.conf` (mode `0600`). Note: `rclone obscure` is **not** encryption; treat `~/.config/rclone/rclone.conf` as plaintext key material.
3. Transcribe the four plaintext values (or QR codes generated offline) onto your physical escrow sheet.

### 1.2 Export the Atuin Encryption Key

After registering your owner account on `https://atuin.example.com`:

```bash
atuin key
```

Record the BIP39 mnemonic / base64 key in both your Git-synced secret manager and your offline escrow sheet. Verify on a second device or clean profile that `atuin login` with that key decrypts history.

### 1.3 Escrow the `rustic` / `restic` Repository Password

When `scripts/seed-secrets.sh` generates `/vixygrey-server/secrets/restic/password`, it keeps the password out of scrollback (piping to your secret manager CLI or a temporary `0600` file you shred after recording). Copy that exact password onto your offline escrow sheet alongside the bucket name `<bucket-prefix>-ec2-backups` and region `us-west-2`.

---

## 2. Recovery From Offline Escrow (Total Device Loss)

If both your laptop and phone are lost at once:

1. **Recover AWS console / CLI access** using your AWS root/IAM Identity Center recovery credentials.
2. **Recover the secret manager vault** from either:
   - Live `yozakura` (via AWS SSM Session Manager break-glass -> pull encrypted bare repo from `/srv/soft-serve`), or
   - The `<bucket-prefix>-ec2-backups` S3 bucket using the escrowed `rustic`/`restic` repository password.
3. **Unlock the secret manager** with your escrowed master passphrase.
4. **Restore `rclone` access:** Recreate `~/.config/rclone/rclone.conf` (`0600`) by obscuring the escrowed `drive-crypt` and `archive-crypt` passwords and salts with `rclone obscure`. Confirm `rclone ls drive-crypt:docs` lists decrypted filenames.
5. **Restore Atuin history:** Run `atuin login` on the replacement workstation using the escrowed Atuin key.

---

## 3. Rotating a Compromised Crypt Key

`rclone crypt` encrypts each file with the remote's `password` + `password2`. Rotating a compromised key requires re-encrypting objects into a new prefix or remote:

1. Create a temporary remote `[drive-crypt-new]` pointing to a clean prefix (e.g. `drive-s3:<bucket-prefix>-drive/v2`) with freshly generated `password` and `password2`.
2. Copy server-side-decrypted via workstation: `rclone copy drive-crypt: drive-crypt-new:`.
3. Verify file counts and checksums (`rclone check drive-crypt: drive-crypt-new:`).
4. Update all devices to the new credentials, update offline escrow, and remove the old ciphertext prefix once verified.

---

## 4. Quarterly Escrow Verification Checklist

Run alongside the quarterly backup restore drill:

- [ ] Confirm physical escrow sheet is intact, legible, and stored securely.
- [ ] Spot-check that the escrowed `drive-crypt` and `archive-crypt` keys match the secret manager entries.
- [ ] Verify `atuin key` on desktop matches the escrowed Atuin key.
- [ ] Verify the escrowed `rustic`/`restic` password unlocks `<bucket-prefix>-ec2-backups`.
