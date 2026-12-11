# Mobile Client Setup: Termux + `rclone crypt` (`drive-crypt:` Only)

- **Traces:** `FR-CLIENT-001`, `NFR-SEC-006`, [ADR-0013](../../specs/adr/0013-phone-secrets-via-termux.md), [ADR-0019](../../specs/adr/0019-file-storage-rclone-s3.md)
- **Scope:** On-demand encrypted document and media retrieval/upload from Android via Termux directly to S3 (`drive-crypt:`).

## Security Boundaries

1. **Drive bucket only:** The phone accesses **only** `<bucket-prefix>-drive` via `drive-crypt:`. It must **never** hold credentials or crypt keys for `<bucket-prefix>-archive`, `<bucket-prefix>-drive-replica`, or `<bucket-prefix>-ente-photos-replica`.
2. **On-demand only:** No background `bisync` daemon runs on the phone. Copy specific files in or out when needed.
3. **Direct HTTPS to S3:** Traffic goes directly to S3 over TLS with client-side `rclone crypt` encryption (independent of WireGuard). Keep downloads modest to stay within AWS's 100 GB/month free data-transfer-out tier.

---

## 1. Install Packages in Termux

```bash
pkg update && pkg upgrade -y
pkg install -y rclone awscli jq
termux-setup-storage
```

Verify `rclone` version (`>= v1.76.1` recommended so AWS SDK for Go v2 handles IAM Identity Center SSO profiles cleanly):

```bash
rclone version
```

---

## 2. Configure AWS Credentials

### Preferred: IAM Identity Center Device-Code Login (Short-Lived Credentials)

Configure `~/.aws/config` with the `DriveSync` permission set (zero long-lived keys):

```ini
[profile vixygrey-drive]
sso_session = vixygrey-sso
sso_account_id = 123456789012
sso_role_name = DriveSync
region = us-west-2
output = json

[sso-session vixygrey-sso]
sso_start_url = https://d-0000000000.awsapps.com/start
sso_region = us-west-2
sso_registration_scopes = sso:account:access
```

Authenticate when starting a session:

```bash
aws sso login --profile vixygrey-drive --use-device-code
```

### Documented Fallback Exception: `vixygrey-server-phone-drive` IAM User

If IAM Identity Center re-authentication in Termux proves unworkable for day-to-day mobile access, `ADR-0019` permits enabling `createPhoneDriveIamUser: true` in `cdk/config.json`:

1. CDK creates IAM user `vixygrey-server-phone-drive` with the exact `DriveSync` Allow and Deny policy on `<bucket-prefix>-drive` only (zero archive or replica access).
2. Create an access key outside CloudFormation (`aws iam create-access-key --user-name vixygrey-server-phone-drive`) and store it in the phone's entry inside your Git-synced secret manager (never commit it to Git or SSM).
3. Configure `~/.aws/credentials` (mode `0600`) under `[vixygrey-drive]`.
4. **Rotate this key every 90 days** and immediately revoke it if the phone is lost or compromised.

---

## 3. Configure `rclone` (`drive-crypt` Only)

Create `~/.config/rclone/rclone.conf` with mode `0600`, copying **only** the `[drive-s3]` and `[drive-crypt]` sections from [clients/desktop/rclone.conf.example](../desktop/rclone.conf.example):

```bash
mkdir -p ~/.config/rclone
chmod 700 ~/.config/rclone
cat > ~/.config/rclone/rclone.conf <<'EOF'
[drive-s3]
type = s3
provider = AWS
env_auth = true
profile = vixygrey-drive
region = us-west-2
server_side_encryption = AES256
no_check_bucket = true

[drive-crypt]
type = crypt
remote = drive-s3:<bucket-prefix>-drive
filename_encryption = standard
directory_name_encryption = true
password = REPLACE_WITH_RCLONE_OBSCURED_DRIVE_PASSWORD
password2 = REPLACE_WITH_RCLONE_OBSCURED_DRIVE_SALT
EOF
chmod 600 ~/.config/rclone/rclone.conf
```

Retrieve the `drive-crypt` password and salt from your Git-synced secret manager inside Termux (`ADR-0013`) and obscure each with `rclone obscure`. Do **not** configure `[archive-s3]` or `[archive-crypt]` on the phone.

---

## 4. Daily On-Demand Commands

List encrypted documents:

```bash
rclone ls drive-crypt:docs
```

Download a single document to Android shared storage:

```bash
rclone copy "drive-crypt:docs/path/to/file.pdf" ~/storage/downloads/
```

Upload a file into `docs/` (desktop `bisync` will pull it down on its next 10-minute run):

```bash
rclone copy ~/storage/downloads/scan.pdf drive-crypt:docs/inbox/
```

If an environment needs explicit credential export from an SSO profile:

```bash
eval "$(aws configure export-credentials --profile vixygrey-drive --format env)"
rclone ls drive-crypt:docs
```

---

## 5. Lost or Compromised Phone Response

1. **SSO mode:** Revoke active IAM Identity Center sessions for your user in AWS IAM Identity Center.
2. **Fallback IAM user mode:** Immediately disable and delete the access key on `vixygrey-server-phone-drive` (`aws iam delete-access-key`).
3. **Host access:** Revoke the phone's WireGuard peer, `soft-serve` device user, and Atuin session (see also [crypt-key-escrow.md](../../docs/runbooks/crypt-key-escrow.md) if `drive-crypt` key rotation is required).
