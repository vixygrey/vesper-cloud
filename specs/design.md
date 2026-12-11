# System Design Specification (SDS)

- **Project:** `vixygrey-server`
- **Status:** Baseline (Rev 3 + Design Review Remediation)
- **Target Region:** `us-west-2` (primary), `us-east-2` (photo replica)
- **Precedence:** Normative for implementation (see [`AGENTS.md`](../AGENTS.md) §5)
- **Container Runtime:** Rootful **Podman 4.9** systemd Quadlets on Ubuntu 24.04 LTS (never Docker)
- **References:** [`specs/requirements.md`](./requirements.md), [`specs/adr/README.md`](./adr/README.md), [`OVERVIEW.md`](../OVERVIEW.md)

---

## 1. System Topology and Trust Boundaries

### 1.1 Network and Trust Zones

| Zone | Network / Interface | Permitted Traffic | Enforcement Layers |
|---|---|---|---|
| **Public Edge** | Internet -> Elastic IP (uplink ENI, e.g. `ens5`) | TCP `22` (Forgejo rootless Git SSH, rate-limited), `25`, `80`, `443` (TCP only), `465`, `587`, `993`; UDP `51820` (WireGuard) | 1. AWS Security Group (8 rules, IPv4 only)<br>2. Host `nftables` (`inet vixygrey_server`: `input` for UDP `51820`; `forward` DNAT allowlist for container ports)<br>3. Caddy public-path allowlists<br>4. Socket bind address (`<private-ip>:22 -> 2222` for Forgejo) |
| **VPN Plane** | WireGuard `wg0` (`10.8.0.0/24`, server `10.8.0.1`) | Host SSH (`10.8.0.1:22`), Blocky DNS (`10.8.0.1:53`), Syncthing (`10.8.0.1:8384`, `10.8.0.1:22000`), Caddy admin routes (`remote_ip 10.8.0.0/24`) | 1. Encrypted WireGuard tunnel<br>2. `nftables` (`iifname "wg0" ip saddr 10.8.0.0/24 accept`)<br>3. Uplink-only masquerade (never NATs `wg0 -> podman*`, preserving `10.8.0.x` to Caddy)<br>4. Socket bind address (`10.8.0.1`)<br>5. Blocky split-horizon DNS -> `10.8.0.1`<br>6. Caddy `@vpn remote_ip 10.8.0.0/24` |
| **Container Bridge** | Podman `selfhosted.network` (`10.89.0.0/24`, gateway `10.89.0.1`) | East-west HTTP between Caddy and web containers; Postgres `:5432` to `ente-museum`; internal SMTP `:587` to `stalwart`; container DNS to aardvark-dns (`10.89.0.1:53`) | Rootful Podman netavark bridge; `nftables` `input` permits containers **only** to `10.89.0.1:53` (blocked from `10.8.0.1:22` and `10.8.0.1:8384`); `127.0.0.1:2586` loopback publish for host -> ntfy alerts |
| **AWS Control Plane** | IAM + VPC S3 Gateway Endpoint + IMDSv2 | S3 bucket R/W via Gateway Endpoint, SSM Parameter Store reads, Route 53 `_acme-challenge` TXT updates, CloudWatch metrics, SSM Session Manager & Run Command | IAM instance profile (`EC2-VixygreyServer-Role`) with explicit `Deny` on S3 version deletion; IMDSv2 hop limit `2` |

### 1.2 Request Routing and Port Separation

```mermaid
flowchart TB
    subgraph Internet["Public Internet"]
        PubUser["Public / Roaming Client"]
        ExtMTA["External MTA"]
    end

    subgraph VPN["WireGuard Tunnel (10.8.0.0/24)"]
        VpnPeer["Desktop (10.8.0.3) / Phone (10.8.0.2)"]
    end

    subgraph Host["EC2 t4g.medium (uplink ENI: <private-ip>, wg0: 10.8.0.1)"]
        Blocky["Blocky DNS (10.8.0.1:53)"]
        Sshd["Host sshd (10.8.0.1:22)"]
        Syncthing["Syncthing 2.x (10.8.0.1:8384, :22000)"]
        Caddy["Caddy (:80/tcp, :443/tcp)"]
        ForgejoSsh["Forgejo Rootless SSH (<private-ip>:22 -> 2222)"]
        StalwartMail["Stalwart 1.x (:25, :465, :587, :993)"]

        subgraph Bridge["Podman Bridge: selfhosted.network (10.89.0.0/24)"]
            ForgejoHttp["forgejo:3000"]
            StalwartHttp["stalwart:8080 / :587"]
            Sftpgo["sftpgo:8080"]
            EnteMuseum["ente-museum:8080"]
            EnteWeb["ente-web:3000 / :3002"]
            Postgres["postgres:5432"]
            Ntfy["ntfy:80 (also 127.0.0.1:2586)"]
            Freshrss["freshrss:80"]
            Linkding["linkding:9090"]
        end
    end

    VpnPeer -->|"DNS query"| Blocky
    Blocky -.->|"Resolves serviceHostnames -> 10.8.0.1"| VpnPeer
    VpnPeer -->|"SSH 10.8.0.1:22"| Sshd
    VpnPeer -->|"Sync 10.8.0.1:22000"| Syncthing
    VpnPeer -->|"HTTPS to 10.8.0.1:443 (src 10.8.0.x preserved)"| Caddy
    PubUser -->|"HTTPS to EIP:443 (public paths only)"| Caddy
    PubUser -->|"Git SSH to EIP:22 (rate-limited)"| ForgejoSsh
    ExtMTA -->|"SMTP :25"| StalwartMail

    Caddy --> ForgejoHttp
    Caddy --> StalwartHttp
    Caddy --> Sftpgo
    Caddy --> EnteMuseum
    Caddy --> EnteWeb
    Caddy --> Ntfy
    Caddy --> Freshrss
    Caddy --> Linkding
    EnteMuseum --> Postgres
```

---

## 2. AWS CDK Infrastructure Design (`cdk/`)

### 2.1 Typed Configuration Contract (`cdk/lib/props.ts`)

`cdk/config.json` (or an alternate file passed via `-c configFile=config.staging.json`, copied from `cdk/config.example.json`) is validated at synthesis time:

```typescript
export interface VpnPeerConfig {
  readonly name: string;               // e.g. "phone", "desktop", "spare"
  readonly address: string;            // e.g. "10.8.0.2/32"
  readonly publicKeySsmPath: string;   // e.g. "/vixygrey-server/wireguard/peer_phone_pubkey"
}

export interface SelfhostConfig {
  readonly accountId: string;          // e.g. "123456789012" in examples
  readonly domainName: string;         // e.g. "example.com" in examples
  readonly bucketPrefix: string;       // dot-free, non-identifying prefix e.g. "vg-000000"
  readonly awsRegion: string;          // "us-west-2" (D10)
  readonly sesRegion: string;          // "us-west-2" (D10)
  readonly replicaRegion: string;      // "us-east-2" (D12)
  readonly alertEmail: string;         // e.g. "admin@example.com" in examples
  readonly serviceHostnames: string[]; // canonical single source for Route 53 A records + Blocky customDNS:
                                       // ["mail","git","files","photos","photos-api","albums","ntfy","rss","links","autoconfig"]
  readonly bedrockRegions: string[];   // e.g. ["us-west-2", "us-east-1", "us-east-2"]
  readonly monthlyCostBudgetUsd: number;      // default: 50
  readonly monthlyBedrockBudgetUsd: number;   // default: 50
  readonly vpnPeers: VpnPeerConfig[];
  readonly createEnteS3IamUser?: boolean;     // fallback flag (ADR-0003), default false
  readonly createStalwartIamUsers?: boolean;  // fallback flag (ADR-0002, ADR-0009), default true for stalwart-s3 if needed
  readonly dmarcPolicy?: 'none' | 'quarantine' | 'reject'; // start "none" during warm-up
  readonly enableMailDnsRecords?: boolean;    // Phase 1: false (A records only); Phase 2: true (MX/SPF/DMARC/SRV/SES)
  readonly ssoInstanceArn?: string;           // optional: if set, synthesize BedrockInvoke CfnPermissionSet
}
```

Validation rules enforced in `loadConfig()`:
- `bucketPrefix` matches `/^[a-z0-9][a-z0-9-]{2,28}[a-z0-9]$/` (lowercase, no dots, no domain substring).
- `serviceHostnames` is non-empty and deduplicated; both `DnsRecordsConstruct` (Route 53) and `host.env` -> Blocky consume this exact array so public and split-horizon DNS never drift.

### 2.2 Multi-Stack Entrypoint (`cdk/bin/app.ts`)

1. `VixygreyServerReplicaStack` in `env: { account: config.accountId, region: config.replicaRegion }` (`us-east-2`):
   - Provisions `${config.bucketPrefix}-ente-photos-replica`.
2. `VixygreyServerStack` in `env: { account: config.accountId, region: config.awsRegion }` (`us-west-2`):
   - `mainStack.addDependency(replicaStack)` ensures the replica bucket exists before primary replication is attached.
   - Composes the constructs described in §2.3 through §2.10.

### 2.3 `NetworkingConstruct` (`cdk/lib/constructs/networking.ts`)

- **VPC (`ec2.Vpc`):**
  - `ipAddresses: ec2.IpAddresses.cidr('10.42.0.0/24')`, `maxAzs: 1`, `natGateways: 0`, one public subnet, IPv4 only.
- **S3 Gateway Endpoint:**
  - `vpc.addGatewayEndpoint('S3GatewayEndpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 })`.
- **Security Group (`ec2.SecurityGroup`):**
  - `allowAllOutbound: true`, IPv4 only (zero IPv6 rules).
  - Exactly 8 inbound rules from `ec2.Peer.anyIpv4()`:
    - TCP `22` (`Forgejo Git SSH`)
    - TCP `25` (`Stalwart Inbound SMTP`)
    - TCP `80` (`Caddy HTTP / ACME`)
    - TCP `443` (`Caddy HTTPS, TCP only`)
    - TCP `465` (`Stalwart SMTPS Submission`)
    - TCP `587` (`Stalwart STARTTLS Submission`)
    - TCP `993` (`Stalwart IMAPS`)
    - UDP `51820` (`WireGuard VPN`)
- **Elastic IP (`ec2.CfnEIP` + `ec2.CfnEIPAssociation`):**
  - `domain: 'vpc'`, `applyRemovalPolicy(cdk.RemovalPolicy.RETAIN)`.

### 2.4 `StorageConstruct` (`cdk/lib/constructs/storage.ts`) & `VixygreyServerReplicaStack` (`cdk/lib/replica-stack.ts`)

#### Primary Buckets (`us-west-2`)

All four primary buckets enforce `BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`, `enforceSSL: true`, `versioned: true`, `RemovalPolicy.RETAIN`, noncurrent version expiration at `30 days`, and incomplete multipart abort at `7 days`:

| Construct Property | Bucket Name | Extra Configuration |
|---|---|---|
| `cloudDriveBucket` | `${bucketPrefix}-cloud-drive` | Standard lifecycle |
| `entePhotosBucket` | `${bucketPrefix}-ente-photos` | CORS (`GET`, `PUT`, `POST`, `DELETE`, `HEAD` from `https://photos.${domainName}`, `https://albums.${domainName}`; `allowedHeaders: ['*']`; `exposedHeaders: ['ETag']`; `maxAge: 3000`); S3 CRR to `us-east-2` |
| `mailBlobsBucket` | `${bucketPrefix}-mail-blobs` | Standard lifecycle |
| `backupsBucket` | `${bucketPrefix}-ec2-backups` | Standard lifecycle; S3 Standard only (no Glacier transitions) |

#### Replica Bucket (`us-east-2`) and Cross-Region Replication

- `VixygreyServerReplicaStack` creates `${bucketPrefix}-ente-photos-replica` with `versioned: true`, `S3_MANAGED`, `BLOCK_ALL`, `enforceSSL: true`, `RETAIN`, and `noncurrentVersionExpiration: 90 days`.
- `StorageConstruct` creates IAM Role `EntePhotosReplicationRole` (`s3.amazonaws.com` principal):
  - `s3:GetReplicationConfiguration`, `s3:ListBucket` on primary bucket.
  - `s3:GetObjectVersionForReplication`, `s3:GetObjectVersionAcl`, `s3:GetObjectVersionTagging` on primary bucket `/*`.
  - `s3:ReplicateObject`, `s3:ReplicateTags`, `s3:ObjectOwnerOverrideToBucketOwner` on replica bucket `/*` (never `s3:ReplicateDelete`).
- Primary bucket `replicationConfiguration`: `Status: 'Enabled'`, `Priority: 1`, `Filter: { Prefix: '' }`, `DeleteMarkerReplication: { Status: 'Disabled' }`.

### 2.5 `SecretsConstruct` (`cdk/lib/constructs/secrets.ts`)

#### SSM Parameter Store Schema (`/vixygrey-server/*`)

Non-secret runtime parameters (`String`) managed by CDK:
- `/vixygrey-server/bundle/s3-uri`: Updated on every `cdk deploy` with `s3://${asset.s3BucketName}/${asset.s3ObjectKey}`.
- `/vixygrey-server/config/host-env`: JSON/env metadata (`DOMAIN_NAME`, `BUCKET_PREFIX`, `AWS_REGION`, `SES_REGION`, `HOSTED_ZONE_ID`, `SRV_VOLUME_ID`, `SERVICE_HOSTNAMES`) read by constant UserData / `bootstrap.sh`.

All secrets live outside CDK as `SecureString` parameters created by `scripts/seed-secrets.sh`:

| SSM Parameter Path | Description | Consumer |
|---|---|---|
| `/vixygrey-server/wireguard/server_private_key` | WireGuard `wg0` server private key | `/etc/wireguard/wg0.conf` |
| `/vixygrey-server/wireguard/server_public_key` | WireGuard `wg0` server public key | Client profiles / verify |
| `/vixygrey-server/wireguard/peer_phone_pubkey` | Phone (`10.8.0.2/32`) public key | `/etc/wireguard/wg0.conf` |
| `/vixygrey-server/wireguard/peer_desktop_pubkey` | Desktop (`10.8.0.3/32`) public key | `/etc/wireguard/wg0.conf` |
| `/vixygrey-server/wireguard/peer_spare_pubkey` | Spare (`10.8.0.4/32`) public key | `/etc/wireguard/wg0.conf` |
| `/vixygrey-server/restic/password` | Restic backup encryption password | `/etc/vixygrey-server/secrets/restic.password` |
| `/vixygrey-server/forgejo/secret_key` | Forgejo `SECRET_KEY` | `/etc/vixygrey-server/secrets/forgejo.env` |
| `/vixygrey-server/forgejo/internal_token` | Forgejo `INTERNAL_TOKEN` | `/etc/vixygrey-server/secrets/forgejo.env` |
| `/vixygrey-server/forgejo/admin_password` | Forgejo first-run admin password | First-run provisioning (`forgejo admin user create`) |
| `/vixygrey-server/forgejo/smtp_password` | Forgejo internal SMTP password (`stalwart:587`) | Forgejo env + Stalwart `plan.ndjson` |
| `/vixygrey-server/ntfy/admin_password_hash` | Bcrypt hash for ntfy admin (`ntfy user hash`) | `/etc/vixygrey-server/secrets/ntfy-server.yml` |
| `/vixygrey-server/ntfy/server_password_hash` | Bcrypt hash for ntfy `server` alert user | `/etc/vixygrey-server/secrets/ntfy-server.yml` |
| `/vixygrey-server/ntfy/server_token` | ntfy token (`tk_...`) bound to `server` user | `ntfy-server.yml` (`auth-tokens`) + host alert scripts |
| `/vixygrey-server/stalwart/admin_password` | Stalwart admin/recovery password | Stalwart declarative apply (`plan.ndjson`) |
| `/vixygrey-server/stalwart/api_key` | Stalwart management API key for backup & plan apply | `bootstrap.sh`, `backup-to-s3.sh` |
| `/vixygrey-server/stalwart/ses_smtp_user` | `ses-smtp-relay` IAM access key ID | `/etc/vixygrey-server/secrets/stalwart.env` |
| `/vixygrey-server/stalwart/ses_smtp_password` | Region-derived SigV4 SES SMTP password | `/etc/vixygrey-server/secrets/stalwart.env` |
| `/vixygrey-server/stalwart/s3_access_key` | Optional `stalwart-s3` key ID (ADR-0009) | `/etc/vixygrey-server/secrets/stalwart.env` |
| `/vixygrey-server/stalwart/s3_secret_key` | Optional `stalwart-s3` secret key (ADR-0009) | `/etc/vixygrey-server/secrets/stalwart.env` |
| `/vixygrey-server/stalwart/acme_access_key` | Optional `stalwart-acme` key ID (ADR-0002) | `/etc/vixygrey-server/secrets/stalwart.env` |
| `/vixygrey-server/stalwart/acme_secret_key` | Optional `stalwart-acme` secret key (ADR-0002) | `/etc/vixygrey-server/secrets/stalwart.env` |
| `/vixygrey-server/sftpgo/admin_password` | SFTPGo first-run admin password | `/etc/vixygrey-server/secrets/sftpgo.env` |
| `/vixygrey-server/sftpgo/smtp_password` | SFTPGo internal SMTP password | SFTPGo env + Stalwart `plan.ndjson` |
| `/vixygrey-server/freshrss/admin_password` | FreshRSS first-run admin password | First-run provisioning |
| `/vixygrey-server/linkding/superuser_password` | Linkding superuser password (`LD_SUPERUSER_PASSWORD`) | `/etc/vixygrey-server/secrets/linkding.env` |
| `/vixygrey-server/syncthing/gui_password_bcrypt` | Syncthing GUI bcrypt password | `/etc/vixygrey-server/config/syncthing/config.xml` |
| `/vixygrey-server/ente/db_password` | Postgres `ente` user password | `postgres.env` + `museum.yaml` |
| `/vixygrey-server/ente/key_encryption` | Ente 32-byte base64 encryption key | `/etc/vixygrey-server/secrets/museum.yaml` |
| `/vixygrey-server/ente/key_hash` | Ente 64-byte base64 hash key | `/etc/vixygrey-server/secrets/museum.yaml` |
| `/vixygrey-server/ente/jwt_secret` | Ente 32-byte base64 JWT secret | `/etc/vixygrey-server/secrets/museum.yaml` |
| `/vixygrey-server/ente/smtp_password` | Ente internal SMTP password | `museum.yaml` + Stalwart `plan.ndjson` |
| `/vixygrey-server/ssh/host_ed25519_key` | Persisted host SSH Ed25519 private key | `/etc/ssh/ssh_host_ed25519_key` |

#### Scoped IAM Users

- `ses-smtp-relay`: Always created. Inline policy permitting `ses:SendRawEmail` and `ses:SendEmail` on `arn:aws:ses:${sesRegion}:${account}:identity/${domainName}`. Access keys are created outside CloudFormation by `scripts/seed-secrets.sh`, which derives the region-specific SigV4 SES SMTP password and uploads both to SSM.
- Optional single-purpose fallback users (feature-flagged per ADR-0002, ADR-0003, ADR-0009): `stalwart-s3` (R/W on `${bucketPrefix}-mail-blobs`), `stalwart-acme` (condition-scoped Route 53 `_acme-challenge.*` TXT), `ente-s3` (R/W on `${bucketPrefix}-ente-photos`).

### 2.6 `ConfigBundleConstruct` (`cdk/lib/constructs/config-bundle.ts`)

- Packages `host/` as an `s3_assets.Asset` and grants read to `EC2-VixygreyServer-Role`.
- Writes `s3://${asset.s3BucketName}/${asset.s3ObjectKey}` to SSM `StringParameter` `/vixygrey-server/bundle/s3-uri` and writes non-secret host metadata (including `SRV_VOLUME_ID` and `SERVICE_HOSTNAMES`) to `/vixygrey-server/config/host-env`.
- **Non-replacing config deploys:** Because UserData never interpolates `asset.s3ObjectKey` or `asset.assetHash`, edits under `host/` never modify the LaunchTemplate or replace the EC2 instance. An optional `AwsCustomResource` (or operator command `scripts/deploy-host.sh`) invokes `ssm:SendCommand` (`AWS-RunShellScript`) on the running instance to pull `/vixygrey-server/bundle/s3-uri` and run `/opt/vixygrey-server/host/bootstrap.sh`.

### 2.7 `ComputeConstruct` (`cdk/lib/constructs/compute.ts`)

#### IAM Instance Role (`EC2-VixygreyServer-Role`)

1. **Managed Policy:** `AmazonSSMManagedInstanceCore`.
2. **Primary S3 Buckets Read/Write:**
   - `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload` on the four primary bucket `/*` ARNs.
   - `s3:ListBucket`, `s3:ListBucketMultipartUploads`, `s3:GetBucketLocation` on the four primary bucket ARNs.
3. **Explicit S3 Version-Purge and Tamper Deny:**
   - `Effect: Deny` for `s3:DeleteObjectVersion`, `s3:PutBucketVersioning`, `s3:PutLifecycleConfiguration`, `s3:PutBucketPolicy`, `s3:DeleteBucket` on the four primary bucket ARNs and `/*`.
4. **SSM Parameter Store Secrets (dual-ARN grant):**
   - `ssm:GetParameter`, `ssm:GetParameters`, `ssm:GetParametersByPath` on **both**:
     - `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server`
     - `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/*`
   - `kms:Decrypt` on `*` conditioned on `kms:ViaService = ssm.${region}.amazonaws.com`.
5. **Route 53 ACME DNS-01 (ADR-0002):**
   - `route53:ChangeResourceRecordSets` on `arn:aws:route53:::hostedzone/${hostedZoneId}` with:
     - `ForAllValues:StringLike`: `{ 'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['_acme-challenge.*'] }`
     - `ForAllValues:StringEquals`: `{ 'route53:ChangeResourceRecordSetsRecordTypes': ['TXT'] }`
   - `route53:GetChange`, `route53:ListResourceRecordSets` on the hosted zone, plus `route53:ListHostedZonesByName` on `*`.
6. **CloudWatch Custom Metrics:**
   - `cloudwatch:PutMetricData` on `*` conditioned on `cloudwatch:namespace = VixygreyServer`.
7. **Zero Bedrock permissions:** `EC2-VixygreyServer-Role` has no `bedrock:*` grants (ADR-0004).

#### Launch Template, Instance, `/srv` Volume, and Constant UserData

- **Launch Template:** `t4g.medium`, Ubuntu 24.04 ARM64 SSM AMI, `requireImdsv2: true`, `httpPutResponseHopLimit: 2`, `creditSpecification: UNLIMITED`, encrypted 20 GB `gp3` root volume (`/dev/sda1`, `deleteOnTermination: true`).
- **Standalone `/srv` Data Volume (`ec2.Volume` + `ec2.CfnVolumeAttachment`):** 40 GB `gp3`, encrypted, `RemovalPolicy.RETAIN`, tagged `Name: vixygrey-server-srv` and `DlmSnapshot: daily`, attached at `/dev/sdf`. Its volume ID (`vol-...`) is exported into `/vixygrey-server/config/host-env` so `bootstrap.sh` resolves `/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol<id-without-hyphen>` deterministically.
- **Constant UserData Loader (`< 2 KB`, never changes across `host/` edits):**
  ```bash
  #!/usr/bin/env bash
  set -euo pipefail
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq unzip jq curl gnupg ca-certificates

  # Install AWS CLI v2 ARM64 with official PGP signature verification
  if ! command -v aws >/dev/null 2>&1; then
    AWS_CLI_GPG_FPR="FB5DB77FD5C118B80511ADA8A6310ACC4672475C"
    curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip" -o /tmp/awscliv2.zip
    curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip.sig" -o /tmp/awscliv2.zip.sig
    gpg --batch --keyserver hkps://keys.openpgp.org --recv-keys "${AWS_CLI_GPG_FPR}" \
      || gpg --batch --keyserver hkps://keyserver.ubuntu.com --recv-keys "${AWS_CLI_GPG_FPR}"
    gpg --batch --verify /tmp/awscliv2.zip.sig /tmp/awscliv2.zip
    unzip -q -o /tmp/awscliv2.zip -d /tmp
    /tmp/aws/install --update
    rm -rf /tmp/aws /tmp/awscliv2.zip /tmp/awscliv2.zip.sig
  fi

  IMDS_TOKEN="$(curl -fsS -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")"
  AWS_REGION="$(curl -fsS -H "X-aws-ec2-metadata-token: ${IMDS_TOKEN}" http://169.254.169.254/latest/meta-data/placement/region)"

  BUNDLE_URI="$(aws ssm get-parameter --region "${AWS_REGION}" --name /vixygrey-server/bundle/s3-uri --query 'Parameter.Value' --output text)"
  mkdir -p /opt/vixygrey-server/host
  aws s3 cp "${BUNDLE_URI}" /opt/vixygrey-server/bundle.zip --region "${AWS_REGION}"
  unzip -q -o /opt/vixygrey-server/bundle.zip -d /opt/vixygrey-server/host
  chmod +x /opt/vixygrey-server/host/bootstrap.sh
  /opt/vixygrey-server/host/bootstrap.sh
  ```

### 2.8 `DnsMailConstruct` (`cdk/lib/constructs/dns-mail.ts`)

- Looks up the existing zone via `route53.HostedZone.fromLookup(this, 'Zone', { domainName })`.
- **Phase 1 (Always provisioned):** Creates `A` records (`TTL: 300s` -> Elastic IP) for every hostname in `config.serviceHostnames` (`mail`, `git`, `files`, `photos`, `photos-api`, `albums`, `ntfy`, `rss`, `links`, `autoconfig`) so Phase 1 Caddy ACME (`git.`, `ntfy.`) works immediately.
- **Phase 2 (when `enableMailDnsRecords: true`):**
  - Apex `MX`: `10 mail.${domainName}`
  - Apex `TXT` (SPF): `"v=spf1 include:amazonses.com -all"`
  - `_dmarc.${domainName}` `TXT`: `"v=DMARC1; p=${dmarcPolicy}; rua=mailto:dmarc@${domainName}; adkim=s; aspf=r"`
  - Discovery `SRV` records: `_caldavs._tcp`, `_carddavs._tcp` (`0 1 443 mail.${domainName}`), `_imaps._tcp` (`0 1 993 mail.${domainName}`), `_submissions._tcp` (`0 1 465 mail.${domainName}`).
  - `ses.EmailIdentity` for `ses.Identity.publicHostedZone(zone)` with `mailFromDomain: bounce.${domainName}` (auto-publishes 3 Easy DKIM CNAMEs + `bounce.` MX & SPF TXT).

### 2.9 `MonitoringConstruct` (`cdk/lib/constructs/monitoring.ts`)

- **SNS Alert Topic:** Subscribes `config.alertEmail`.
- **CloudWatch Alarms:**
  1. `SystemStatusAlarm`: `StatusCheckFailed_System` (period 1 min, eval 2, >= 1) -> EC2 `RECOVER` action + SNS.
  2. `InstanceStatusAlarm`: `StatusCheckFailed_Instance` (period 1 min, eval 3, >= 1) -> SNS.
  3. `CpuSurplusAlarm`: `CPUSurplusCreditsCharged` (period 5 min, eval 1, > 0) -> SNS.
  4. `BackupHeartbeatAlarm`: `VixygreyServer` / `BackupSuccess` (`Maximum`, period 26 h, eval 1, < 1, `TreatMissingData.BREACHING`) -> SNS.
- **DLM Daily Snapshot Policy:** Targets `DlmSnapshot: daily` (`/srv` volume), runs at `04:00 UTC`, retains `7` snapshots.

### 2.10 `BudgetsConstruct` (`cdk/lib/constructs/budgets.ts`)

1. **`MonthlyTotalCostBudget` (`COST`):** Limit `config.monthlyCostBudgetUsd` (`$50`), alerts `alertEmail` at `80%` `ACTUAL` and `100%` `FORECASTED`.
2. **`MonthlyDataTransferOutBudget` (`USAGE`):** Limit `100 GB`, filtered using `UsageTypeGroup` internet egress groups (`EC2: Data Transfer - Internet (Out)`, `S3: Data Transfer - Internet (Out)`) rather than unprefixed `DataTransfer-Out-Bytes`, alerting at `70%` (`70 GB`) and `90%` (`90 GB`) `ACTUAL`.
3. **`MonthlyBedrockMarketplaceCostBudget` (`COST`):** Limit `config.monthlyBedrockBudgetUsd`, covering third-party model charges billed via AWS Marketplace (`BillingEntity: ['AWS Marketplace']`) alongside `Service: ['Amazon Bedrock']` (or two paired filters / Cost Category so Anthropic Claude spend is never missed), alerting at `50%`, `80%`, and `100%` `ACTUAL` + `100%` `FORECASTED`.
4. **AWS AI Cost Budget (Deploy Runbook + Optional Custom Resource / CLI):** Configures an account-level AWS **AI Cost Budget** (`PublicOnDemandCost`, `Bedrock: Inference Model (Token)`, **All models**, zero additional filters) notifying the SNS alert topic within minutes of usage, with **Block Bedrock requests (SCP)** enabled when deployed in an AWS Organizations member account.

---

## 3. Host Bootstrap and OS Hardening (`host/`)

### 3.1 Idempotent Bootstrap Pipeline (`host/bootstrap.sh`)

`bootstrap.sh` fetches `/vixygrey-server/config/host-env` from SSM, resolves the primary uplink interface (`ip -o -4 route show to default | awk '{print $5; exit}'`) and primary ENI private IP (`IMDSv2 local-ipv4`), writes `/etc/vixygrey-server/host.env`, and executes 10 idempotent stages:

1. **Stage 1: Packages & Time Sync (Chrony)**
   - Installs `podman`, `uidmap`, `slirp4netns`, `aardvark-dns`, `netavark`, `wireguard-tools`, `nftables`, `restic`, `sqlite3`, `zstd`, `jq`, `gettext-base`, `chrony`, `unattended-upgrades`, `apt-listchanges`.
   - Configures `/etc/chrony/sources.d/amazon-time-sync.sources` with `server 169.254.169.123 prefer iburst minpoll 4 maxpoll 4`, restarts `chrony`, and verifies synchronization.
   - Explicitly disables `podman-auto-update.timer` (`systemctl disable --now podman-auto-update.timer`, ADR-0017).
2. **Stage 2: Deterministic `/srv` Volume Mount & 2 GiB Swap**
   - Resolves the attached 40 GB EBS volume deterministically via `/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${SRV_VOLUME_ID//-}` (waits up to 30 s for udev symlink).
   - Formats with `mkfs.ext4 -L vixygrey-srv` **only if `blkid` finds no existing filesystem**.
   - Persists `LABEL=vixygrey-srv /srv ext4 defaults,noatime,nofail 0 2` in `/etc/fstab` and mounts `/srv`.
   - Creates 2 GiB `/swapfile` (`chmod 0600`, `mkswap`, `swapon`) if absent.
3. **Stage 3: State vs Config Directory Separation**
   - **Stateful data (`/srv` only):** `/srv/{caddy/data,caddy/config,forgejo,ntfy,stalwart/etc,stalwart/data,sftpgo,ente/postgres,freshrss,linkding,syncthing,_dumps}`.
   - **Rebuildable rendered configs (`/etc/vixygrey-server/config`):** `/etc/vixygrey-server/config/{caddy,blocky,forgejo,ntfy,stalwart,sftpgo,syncthing,restic}` (`chmod 0755`).
   - **Secrets (`/etc/vixygrey-server/secrets`):** `chmod 0700 root:root`.
   - Applies container UID/GID ownership (e.g., `1000:1000` for Forgejo rootless, SFTPGo, Syncthing; `2000:2000` for Stalwart 1.x; `70:70` for Postgres Alpine).
4. **Stage 4: Sysctl, Journald Privacy Cap, and Unattended Upgrades**
   - Installs `/etc/sysctl.d/99-vixygrey-server.conf` (`net.ipv4.ip_forward = 1`, `net.ipv4.conf.all.src_valid_mark = 1`, `vm.swappiness = 10`).
   - Installs `/etc/systemd/journald.conf.d/10-vixygrey-server.conf` (`SystemMaxUse=256M`, `MaxRetentionSec=14d`) and reloads `systemd-journald`.
   - Configures `unattended-upgrades` with `Automatic-Reboot "true"` and `Automatic-Reboot-Time "05:30"` (well outside the `03:15` backup and `04:00` DLM snapshot windows).
5. **Stage 5: Secret Fetching & Template Rendering**
   - Fetches `/vixygrey-server` recursively from SSM (`--path /vixygrey-server --recursive --with-decryption`).
   - Writes `0600 root:root` secret files under `/etc/vixygrey-server/secrets/` (`restic.password`, `forgejo.env`, `ntfy-alert.env`, `ntfy-server.yml`, `stalwart.env`, `sftpgo.env`, `linkding.env`, `postgres.env`, `museum.yaml`).
   - Generates Blocky `customDNS.mapping` dynamically from `SERVICE_HOSTNAMES` in `host.env` (single source of truth matching Route 53) and renders all `.tmpl` config files into `/etc/vixygrey-server/config/`.
6. **Stage 6: WireGuard (`wg0`)**
   - Renders `/etc/wireguard/wg0.conf` (`0600 root:root`).
   - If `wg0` is already up, reloads peers in place with `wg syncconf wg0 <(wg-quick strip wg0)` so active admin sessions never drop; otherwise runs `systemctl enable --now wg-quick@wg0.service`.
7. **Stage 7: Host `sshd` Rebind to `10.8.0.1:22`**
   - Disables Ubuntu 24.04 socket activation (`systemctl disable --now ssh.socket`), installs `/etc/ssh/sshd_config.d/10-vixygrey-server.conf` (`ListenAddress 10.8.0.1`, `Port 22`, key-only auth, `PermitRootLogin no`), installs `ssh.service` drop-in ordering `After=wg-quick@wg0.service` and `Requires=wg-quick@wg0.service`, optionally restores persisted Ed25519 host key from SSM, and enables `ssh.service`.
8. **Stage 8: Isolated Host Firewall (`nftables`)**
   - Renders `host/nftables/selfhost.nft.tmpl` (interpolating `${UPLINK_IFACE}`) to `/etc/nftables.d/vixygrey-server.nft`.
   - Replaces `/etc/nftables.conf` so it **never** executes a global `flush ruleset` — it only includes `/etc/nftables.d/vixygrey-server.nft`, which deletes and recreates `table inet vixygrey_server` alone, leaving Podman/netavark's `netavark` table untouched across reloads and restarts.
9. **Stage 9: Render and Install Podman Quadlets (with Forgejo Drop-in)**
   - Copies static `host/quadlets/*.{network,container}` to `/etc/containers/systemd/`.
   - Renders any `host/quadlets/*.tmpl` files with explicit `envsubst` variable lists (never leaving literal `${...}` in Quadlets).
   - Renders `/etc/containers/systemd/forgejo.container.d/10-publish.conf` with `PublishPort=${PRIVATE_IP}:22:2222/tcp` so private IP changes on instance replacement are handled cleanly.
   - Runs `/usr/libexec/podman/quadlet -dryrun` as a pre-reload sanity check, then `systemctl daemon-reload` and starts active phase units.
10. **Stage 10: Systemd Maintenance & Health Timers**
    - Installs `host/systemd/*.{service,timer}` and `host/sbin/*.sh`, enables `restic-backup.timer`, `disk-check.timer`, `cert-check.timer`, and `podman-prune.timer`.

### 3.2 Host Firewall Specification (`host/nftables/selfhost.nft.tmpl`)

`/etc/nftables.conf` contains strictly:
```nft
#!/usr/sbin/nft -f
# Intentionally omits global "flush ruleset" so Podman/netavark tables survive reload.
include "/etc/nftables.d/vixygrey-server.nft"
```

`/etc/nftables.d/vixygrey-server.nft` (rendered from template with `${UPLINK_IFACE}`):
```nft
table inet vixygrey_server
delete table inet vixygrey_server

table inet vixygrey_server {
    chain input {
        type filter hook input priority 0; policy drop;

        ct state established,related accept
        ct state invalid drop
        iifname "lo" accept

        # WireGuard VPN peers (10.8.0.0/24) for host sshd, Blocky DNS, Syncthing, and Caddy admin
        iifname "wg0" ip saddr 10.8.0.0/24 accept

        # Podman containers: ONLY internal aardvark-dns on the bridge gateway (no access to host sshd or 10.8.0.1)
        iifname "podman*" ip daddr 10.89.0.1 udp dport 53 accept
        iifname "podman*" ip daddr 10.89.0.1 tcp dport 53 accept

        # Public host-served port: WireGuard UDP 51820 only (all TCP public services are DNAT'd containers handled in forward)
        iifname "${UPLINK_IFACE}" udp dport 51820 accept

        # Essential ICMP
        ip protocol icmp icmp type { echo-request, destination-unreachable, time-exceeded } limit rate 10/second accept
    }

    chain forward {
        type filter hook forward priority 0; policy drop;

        ct state established,related accept
        ct state invalid drop

        # Public inbound TCP to published Podman containers (netavark DNATs in prerouting -> enters forward)
        iifname "${UPLINK_IFACE}" ct status dnat ct original proto-dst { 25, 80, 443, 465, 587, 993 } accept
        iifname "${UPLINK_IFACE}" ct status dnat ct original proto-dst 22 ct state new limit rate 15/minute burst 30 packets accept

        # VPN peers: egress to Internet and access to published containers (e.g. Caddy on 10.8.0.1:443)
        iifname "wg0" ip saddr 10.8.0.0/24 accept

        # Container outbound egress (ACME, DoH upstreams, SES relay, S3 gateway endpoint)
        iifname "podman*" accept
    }

    chain postrouting {
        type nat hook postrouting priority srcnat; policy accept;

        # Masquerade VPN client traffic ONLY when exiting the uplink ENI (NEVER on wg0 or podman*, preserving 10.8.0.x to Caddy)
        ip saddr 10.8.0.0/24 oifname "${UPLINK_IFACE}" masquerade
    }
}
```

### 3.3 WireGuard Server Template (`host/wireguard/wg0.conf.tmpl`)

```ini
[Interface]
Address = 10.8.0.1/24
ListenPort = 51820
PrivateKey = ${WG_SERVER_PRIVATE_KEY}

# Peer 1: Phone (CalyxOS)
[Peer]
PublicKey = ${WG_PEER_PHONE_PUBKEY}
AllowedIPs = 10.8.0.2/32

# Peer 2: Desktop
[Peer]
PublicKey = ${WG_PEER_DESKTOP_PUBKEY}
AllowedIPs = 10.8.0.3/32

# Peer 3: Spare / Recovery
[Peer]
PublicKey = ${WG_PEER_SPARE_PUBKEY}
AllowedIPs = 10.8.0.4/32
```

---

## 4. Podman Quadlets, Image Pinning, and Service Configurations

### 4.1 Common Quadlet Contract and Image Pinning Matrix (ADR-0017)

- All web services attach to `selfhosted.network` (`Subnet=10.89.0.0/24`, `Gateway=10.89.0.1`).
- Every `.container` unit sets `OnFailure=notify-ntfy@%n.service`, `NoNewPrivileges=true`, `DropCapability=ALL`, `PodmanArgs=--memory=<limit>`, `Restart=on-failure`, `RestartSec=5s`, and **omits** `AutoUpdate=registry` and `:Z`.
- Every `Image=` line pins `<registry>/<repo>:<exact-version>@sha256:<digest>` (resolved at implementation time and kept current by Renovate PRs).
- Evaluate `UserNS=auto` per container during phase gates so each container gets an isolated host UID range where compatible with bind-mounted `/srv` volumes.

| Service | Quadlet | Image (Pin exact version + `@sha256:...` via Renovate) | Ports / Bind | Mem Cap | Notes |
|---|---|---|---|---|---|
| **Caddy** | `caddy.container` | `docker.io/library/caddy:2.11.9-alpine` | `80:80/tcp`, `443:443/tcp` (TCP only) | `64m` | `AddCapability=NET_BIND_SERVICE`; access logs disabled |
| **Blocky** | `blocky.container` | `ghcr.io/0xerr0r/blocky:v0.38.0` | `10.8.0.1:53:53/udp`, `10.8.0.1:53:53/tcp` | `160m`* | `Requires=wg-quick@wg0.service`; `ReadOnly=true`; tune to `256m` or OISD small after Phase 1 measurement |
| **Forgejo** | `forgejo.container` + `10-publish.conf` | `codeberg.org/forgejo/forgejo:15.0.12-rootless` | `${PRIVATE_IP}:22:2222/tcp` (drop-in); `:3000` internal | `384m` | UID `1000`, **zero** `AddCapability`, built-in Go SSH on `2222` |
| **ntfy** | `ntfy.container` | `docker.io/binwiederhier/ntfy:v2.38.4` | `127.0.0.1:2586:80/tcp` (loopback alerts); `:80` internal | `48m` | `ReadOnly=true`; declarative `auth-users`, `auth-access`, `auth-tokens` |
| **Stalwart** | `stalwart.container` | `docker.io/stalwartlabs/stalwart:v1.2.4` | `25:25`, `465:465`, `587:587`, `993:993` TCP; `:8080` internal | `384m` | `Init=true`, UID/GID `2000`, `/etc/stalwart` + `/var/lib/stalwart`, declarative NDJSON plan, online checkpoint backup |
| **SFTPGo** | `sftpgo.container` | `docker.io/drakkan/sftpgo:v2.7.6` | `:8080` internal | `128m` | IMDSv2 S3 auth on `${bucketPrefix}-cloud-drive`; WebDAV enabled |
| **FreshRSS** | `freshrss.container` | `docker.io/freshrss/freshrss:1.31.0` | `:80` internal | `128m` | SQLite `/srv/freshrss`; Google Reader API |
| **Linkding** | `linkding.container` | `docker.io/sissbruecker/linkding:1.47.0` | `:9090` internal | `192m` | SQLite `/srv/linkding`; `/admin*` VPN-only |
| **Syncthing** | `syncthing.container` | `docker.io/syncthing/syncthing:2.2.0` | `10.8.0.1:8384:8384/tcp`, `10.8.0.1:22000:22000/tcp` | `192m` | Syncthing 2.x (SQLite); `Requires=wg-quick@wg0.service`; discovery/relays off |
| **Postgres** | `postgres.container` | `docker.io/library/postgres:16.15-alpine` | `:5432` internal only | `256m` | `/srv/ente/postgres`; `pg_dumpall` nightly |
| **Ente Server** | `ente-museum.container` | `ghcr.io/ente/server:<exact-tag>` | `:8080` internal | `192m` | Current `ghcr.io/ente/` org; tests IMDSv2 first (ADR-0003) |
| **Ente Web** | `ente-web.container` | `ghcr.io/ente/web:<exact-tag>` | `:3000`, `:3002` internal | `96m` | Current `ghcr.io/ente/` org; `ENTE_API_ORIGIN=https://photos-api.${DOMAIN_NAME}` |

### 4.2 Blocky Split-Horizon DNS (`blocky.container`, `/etc/vixygrey-server/config/blocky/config.yml`)

- Mounted read-only from `/etc/vixygrey-server/config/blocky/config.yml:/app/config.yml:ro` (no config under `/srv`).
- `bootstrap.sh` generates `customDNS.mapping` directly from `SERVICE_HOSTNAMES` so every hostname in Route 53 (`mail`, `git`, `files`, `photos`, `photos-api`, `albums`, `ntfy`, `rss`, `links`, `autoconfig`) resolves to `10.8.0.1`.
- Upstreams: `https://dns.quad9.net/dns-query`, `https://cloudflare-dns.com/dns-query`; bootstrap DNS `9.9.9.9`, `1.1.1.1`.
- Blocklists: StevenBlack + OISD (`small` or `big` — measure RSS under `podman stats` in Phase 1 and adjust cap/list accordingly).

### 4.3 Caddy Reverse Proxy (`caddy.container`, `/etc/vixygrey-server/config/caddy/Caddyfile`)

- Publishes `80:80/tcp` and `443:443/tcp` only (no `443/udp`).
- Global block sets `email admin@${DOMAIN_NAME}` and omits HTTP access logs (NFR-PRIV-001).
- Reusable `(vpn_only)` snippet checks `not remote_ip 10.8.0.0/24` and responds `404`.
- Enforces VPN gating on:
  - `git.${DOMAIN_NAME}`: `/admin*`, `/-/admin*`
  - `mail.${DOMAIN_NAME}`: allows only `/.well-known/*`, `/jmap*`, `/dav/*`, `/auth/*` off-VPN (plus `/.well-known/caldav` -> `/dav/cal/`, `/.well-known/carddav` -> `/dav/card/`); forwards `X-Forwarded-For` to Stalwart so Stalwart Auto-ban sees real client IPs
  - `files.${DOMAIN_NAME}`: `/web/admin*`, `/api/v2/*`
  - `links.${DOMAIN_NAME}`: `/admin*`
- Proxies `ntfy.`, `autoconfig.`, `rss.`, `photos-api.`, `photos.` (`:3000`), and `albums.` (`:3002`).

### 4.4 Forgejo Rootless LTS & Secrets Repo (`forgejo.container`, `forgejo.container.d/10-publish.conf`)

- Image: `codeberg.org/forgejo/forgejo:15.0.12-rootless@sha256:...` (runs as UID 1000, zero `AddCapability` lines).
- Drop-in `/etc/containers/systemd/forgejo.container.d/10-publish.conf` rendered at bootstrap:
  ```ini
  [Container]
  PublishPort=${PRIVATE_IP}:22:2222/tcp
  ```
- Config (`/etc/vixygrey-server/config/forgejo/app.ini` + `/etc/vixygrey-server/secrets/forgejo.env`):
  - `DB_TYPE=sqlite3`, `PATH=/var/lib/gitea/data/forgejo.db` (mapped to `/srv/forgejo`)
  - `SSH_PORT=22`, `SSH_LISTEN_PORT=2222`, `START_SSH_SERVER=true`
  - `DISABLE_REGISTRATION=true`, `REQUIRE_SIGNIN_VIEW=true`
  - Outbound SMTP via `stalwart:587` using `forgejo@${DOMAIN_NAME}`.
- **Per-Device Secrets Repository Access (ADR-0014, ADR-0015):**
  - Because Forgejo user SSH keys are account-wide and each key can only be registered once across the instance, every device uses a dedicated **write-enabled repository deploy key** attached strictly to `<user>/<secrets-repo>`.
  - Each client configures a dedicated SSH `Host` alias in `~/.ssh/config` (e.g. `Host secrets-git` with `HostName git.<domain>`, `User git`, `IdentityFile ~/.ssh/id_ed25519_secrets`, `IdentitiesOnly yes`).
  - Branch protection on the secrets repo default branch disables force-pushes and branch deletion for **all** pushers (explicitly including deploy keys).

### 4.5 ntfy 2.x Declarative Auth & Loopback Alerting (`ntfy.container`, `/etc/vixygrey-server/secrets/ntfy-server.yml`)

- Image: `docker.io/binwiederhier/ntfy:v2.38.4@sha256:...`, `ReadOnly=true`, `--memory=48m`.
- Publishes `127.0.0.1:2586:80/tcp` on host loopback (for host scripts/systemd units) in addition to `:80` on `selfhosted.network` for Caddy.
- Rendered `/etc/vixygrey-server/secrets/ntfy-server.yml` (`0600 root:root`, mounted read-only at `/etc/ntfy/server.yml`):
  ```yaml
  base-url: "https://ntfy.${DOMAIN_NAME}"
  listen-http: ":80"
  behind-proxy: true
  cache-file: "/var/lib/ntfy/cache.db"
  auth-file: "/var/lib/ntfy/user.db"
  auth-default-access: "deny-all"
  auth-users:
    - "admin:${NTFY_ADMIN_PASSWORD_HASH}:admin"
    - "server:${NTFY_SERVER_PASSWORD_HASH}:user"
  auth-access:
    - "*:up*:write-only"
    - "server:alerts:wo"
  auth-tokens:
    - "server:${NTFY_SERVER_TOKEN}:host-alerts"
  enable-login: true
  enable-signup: false
  ```
  Note: In ntfy config syntax, `*` (not `everyone`) represents the anonymous user.

### 4.6 Stalwart 1.x Declarative Mail, Calendar, Contacts & Online Backup (`stalwart.container`)

- **Quadlet (`stalwart.container`):**
  - `Image=docker.io/stalwartlabs/stalwart:v1.2.4@sha256:...`
  - `PodmanArgs=--init --memory=384m` (Stalwart 1.x requires an init process as PID 1 for signal forwarding)
  - `Network=selfhosted.network`
  - `PublishPort=25:25/tcp`, `PublishPort=465:465/tcp`, `PublishPort=587:587/tcp`, `PublishPort=993:993/tcp`
  - `AddCapability=NET_BIND_SERVICE`
  - `EnvironmentFile=/etc/vixygrey-server/secrets/stalwart.env`
  - `Volume=/srv/stalwart/etc:/etc/stalwart`
  - `Volume=/srv/stalwart/data:/var/lib/stalwart`
  - `Volume=/srv/_dumps/stalwart:/var/backups/stalwart` (target for built-in online RocksDB backups)
- **Two-Part Declarative Configuration (Stalwart 1.x architecture):**
  1. **`/srv/stalwart/etc/config.json`** (minimal bootstrap file containing only data store settings):
     ```json
     {"@type":"RocksDb","path":"/var/lib/stalwart/"}
     ```
  2. **Idempotent NDJSON Plan (`/etc/vixygrey-server/config/stalwart/plan.ndjson`)** applied via `stalwart-cli apply --file plan.ndjson` (on initial deploy in `STALWART_RECOVERY_MODE=1`, and on subsequent config runs via API key + `stalwart-cli create Action/ReloadSettings`):
     - `Domain` (`upsert` on `name`): `${DOMAIN_NAME}` with `certificateManagement` pointing to the Let's Encrypt `Dns01` `AcmeProvider`, `dkimManagement: Manual` (SES Easy DKIM signs outbound mail without double-signing), `dnsManagement: Manual` (CDK owns all non-ACME DNS records).
     - `SystemSettings` (`update`): `defaultHostname: "mail.${DOMAIN_NAME}"`, `defaultDomainId`, console logging without ANSI colors at `info` level (NFR-PRIV-001).
     - `BlobStore` (`update`): `@type: "S3"`, `bucket: "${BUCKET_PREFIX}-mail-blobs"`, `region: {"@type": "UsWest2"}`, `verifyAfterWrite: false` (AWS S3 guarantees durability on ACK), credentials read via `EnvironmentVariable` (`STALWART_S3_ACCESS_KEY` / `STALWART_S3_SECRET_KEY`, or IMDS test per ADR-0009).
     - `DnsServer` + `AcmeProvider` (`upsert`): Route 53 DNS provider scoped to `${HOSTED_ZONE_ID}` + Let's Encrypt `challengeType: "Dns01"` with `subjectAlternativeNames: ["mail.${DOMAIN_NAME}"]`.
     - `MtaRoute` (`upsert`): `@type: "Relay"`, `name: "ses"`, `host: "email-smtp.${SES_REGION}.amazonaws.com"`, `port: 587`, `protocol: "smtp"`, `implicitTls: false`, `auth: {"@type": "Basic", "username": "${SES_SMTP_USER}", "secret": {"@type": "EnvironmentVariable", "variableName": "SES_SMTP_PASSWORD"}}`, with outbound routing strategy selecting `"ses"` for non-local recipients and `"local"` for `${DOMAIN_NAME}`.
     - `DataRetention` (`update`): Built-in online backup configured with `backupTarget: {"@type": "FileSystem", "path": "/var/backups/stalwart"}`, `backupCompression: "zstd"`, `backupVerify: "size"`, `backupSchedule` set outside the blob purge window.
     - `Auto-ban` (`Security` / `Authentication` settings): Enabled for IMAP, SMTP, JMAP, and HTTP authentication failures, with Caddy trusted proxy headers (`X-Forwarded-For`) enabled so real client IPs are evaluated.
     - **Internal App SMTP Accounts (`upsert` `Account`):** Provisions `forgejo@${DOMAIN_NAME}`, `sftpgo@${DOMAIN_NAME}`, and `ente@${DOMAIN_NAME}` with passwords from SSM so all host apps can send notifications via `stalwart:587`.

### 4.7 SFTPGo, FreshRSS, Linkding, and Syncthing 2.x

- **SFTPGo (`v2.7.6`):** `selfhosted.network:8080`, SQLite `/srv/sftpgo/sftpgo.db`, admin credentials seeded from SSM, WebDAV enabled at `/webdav`, SMTP via `stalwart:587`, default S3 filesystem targeting `${bucketPrefix}-cloud-drive` in `us-west-2` with blank access key/secret (IMDSv2 hop limit 2).
- **FreshRSS (`1.31.0`):** `selfhosted.network:80`, SQLite `/srv/freshrss/data`, Google Reader API enabled, admin user initialized from SSM on first boot.
- **Linkding (`1.47.0`):** `selfhosted.network:9090`, SQLite `/srv/linkding/db.sqlite3`, superuser created via `LD_SUPERUSER_NAME` / `LD_SUPERUSER_PASSWORD` from SSM.
- **Syncthing (`2.2.0`):** Syncthing 2.x uses an SQLite index database (`/srv/syncthing`). Binds `10.8.0.1:8384:8384/tcp` and `10.8.0.1:22000:22000/tcp`, ordered after `wg-quick@wg0.service`. Global discovery, relays, and NAT-PMP disabled; GUI password bcrypt hash rendered from SSM.

### 4.8 Ente Photos Stack (`postgres`, `ente-museum`, `ente-web`)

- **`postgres.container` (`docker.io/library/postgres:16.15-alpine@sha256:...`):** Internal-only on `selfhosted.network:5432`, `/srv/ente/postgres`, `--memory=256m`, `EnvironmentFile=/etc/vixygrey-server/secrets/postgres.env`.
- **`ente-museum.container` (`ghcr.io/ente/server:<exact-tag>@sha256:...`):** Note updated `ghcr.io/ente/` path (old `ghcr.io/ente-io/` no longer resolves). `Requires=postgres.service`, `After=postgres.service`, `--memory=192m`, mounts `/etc/vixygrey-server/secrets/museum.yaml:/museum.yaml:ro`. Targets `${bucketPrefix}-ente-photos` in `us-west-2` (testing empty S3 credentials for IMDSv2 first per ADR-0003), `apps.public-albums: "https://albums.${DOMAIN_NAME}"`, SMTP via `stalwart:587`.
- **`ente-web.container` (`ghcr.io/ente/web:<exact-tag>@sha256:...`):** `Requires=ente-museum.service`, `After=ente-museum.service`, `--memory=96m`, sets runtime environment variable **`ENTE_API_ORIGIN=https://photos-api.${DOMAIN_NAME}`** (never build-time-only `NEXT_PUBLIC_*`). Exposes Photos on `:3000` and Albums on `:3002` internally to Caddy.

---

## 5. Backup, Recovery, Scripts, and Governance Operations

### 5.1 Nightly Backup Pipeline (`host/sbin/backup-to-s3.sh`)

Scheduled by `restic-backup.timer` (`OnCalendar=*-*-* 03:15:00 UTC`, `Persistent=true`). Invoked inside `systemd-inhibit --what=shutdown --who=restic-backup --why="Nightly S3 backup in progress"` so an `unattended-upgrades` reboot can never interrupt `restic prune`.

Key reliability guarantees:
- Uses `set -Eeuo pipefail` so `ERR` traps propagate inside functions.
- Never auto-runs `restic init` (repository initialization is an explicit deploy-runbook step, preventing accidental re-init on transient IAM/network errors).
- Uses Stalwart 1.x's built-in online RocksDB checkpoint backup (`stalwart-cli create Task/StoreMaintenance --field maintenanceType=backup`) — **zero mail downtime**, and keeps only the latest verified checkpoint folder under `/srv/_dumps/stalwart` before restic runs.
- Sends alerts directly to ntfy's loopback listener (`http://127.0.0.1:2586/alerts`) using `Authorization: Bearer ${NTFY_TOKEN}` so Caddy routing/TLS redirects never swallow alerts.
- Registers an `EXIT` trap that reports non-zero exits with a high-priority alert to `http://127.0.0.1:2586/alerts` and guarantees any cleanup completes.

```bash
#!/usr/bin/env bash
set -Eeuo pipefail

source /etc/vixygrey-server/host.env
source /etc/vixygrey-server/secrets/ntfy-alert.env
export RESTIC_REPOSITORY="s3:https://s3.${AWS_REGION}.amazonaws.com/${BUCKET_PREFIX}-ec2-backups"
export RESTIC_PASSWORD_FILE="/etc/vixygrey-server/secrets/restic.password"

DUMP_DIR="/srv/_dumps"
mkdir -p "${DUMP_DIR}"
BACKUP_OK=0

notify_ntfy() {
  local priority="$1"
  local title="$2"
  local msg="$3"
  curl -fsS --max-time 10 \
    -H "Authorization: Bearer ${NTFY_TOKEN}" \
    -H "Title: ${title}" \
    -H "Priority: ${priority}" \
    -d "${msg}" \
    "http://127.0.0.1:2586/alerts" >/dev/null || true
}

on_exit() {
  local rc=$?
  if [[ "${rc}" -ne 0 || "${BACKUP_OK}" -ne 1 ]]; then
    notify_ntfy "high" "Backup Failed" "backup-to-s3.sh exited with code ${rc} on ${DOMAIN_NAME}"
  fi
}
trap on_exit EXIT

# 1. Verify repository is initialized and reachable (NEVER auto-init)
restic snapshots --latest 1 >/dev/null

# 2. Application-consistent SQLite dumps (Forgejo, ntfy, SFTPGo, Linkding, FreshRSS, Syncthing 2.x)
for db_pair in \
  "forgejo:/srv/forgejo/data/forgejo.db" \
  "ntfy-cache:/srv/ntfy/cache.db" \
  "ntfy-user:/srv/ntfy/user.db" \
  "sftpgo:/srv/sftpgo/sftpgo.db" \
  "linkding:/srv/linkding/db.sqlite3"; do
  name="${db_pair%%:*}"
  path="${db_pair#*:}"
  if [[ -f "${path}" ]]; then
    sqlite3 "${path}" ".backup '${DUMP_DIR}/${name}.sqlite3'"
  fi
done

for app_dir in /srv/freshrss /srv/syncthing; do
  if [[ -d "${app_dir}" ]]; then
    find "${app_dir}" \( -name "*.sqlite" -o -name "*.db" \) -type f | while read -r db_file; do
      safe_name="$(printf '%s' "${db_file#/srv/}" | tr '/' '_')"
      sqlite3 "${db_file}" ".backup '${DUMP_DIR}/${safe_name}'"
    done
  fi
done

# 3. Postgres dump (Ente)
if podman container exists postgres; then
  podman exec postgres pg_dumpall -U ente | zstd -q -f -o "${DUMP_DIR}/ente-postgres.sql.zst"
fi

# 4. Stalwart 1.x built-in online RocksDB checkpoint backup (zero downtime)
if systemctl is-active --quiet stalwart.service; then
  rm -rf "${DUMP_DIR}/stalwart/"*
  podman exec stalwart stalwart-cli --url "https://mail.${DOMAIN_NAME}" \
    --api-key "${STALWART_API_KEY}" \
    create Task/StoreMaintenance \
    --field maintenanceType=backup \
    --field "status={\"@type\":\"Pending\",\"due\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}"
  # Wait up to 120s for manifest.json (written last upon verified completion)
  for _ in $(seq 1 60); do
    if find "${DUMP_DIR}/stalwart" -maxdepth 2 -name "manifest.json" | grep -q .; then
      break
    fi
    sleep 2
  done
  find "${DUMP_DIR}/stalwart" -maxdepth 2 -name "manifest.json" | grep -q .
fi

sync

# 5. Restic snapshot and retention
restic backup /srv /etc/wireguard /etc/containers/systemd /etc/vixygrey-server \
  --exclude-file=/etc/vixygrey-server/config/restic/excludes \
  --tag automated

restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune

# 6. Weekly 5% data integrity verification (Sundays)
if [[ "$(date -u +%u)" == "7" ]]; then
  restic check --read-data-subset=5%
fi

# 7. Publish CloudWatch heartbeat and low-priority ntfy notification
aws cloudwatch put-metric-data \
  --region "${AWS_REGION}" \
  --namespace "VixygreyServer" \
  --metric-name "BackupSuccess" \
  --value 1

BACKUP_OK=1
notify_ntfy "low" "Backup Succeeded" "Nightly restic snapshot completed for ${DOMAIN_NAME}"
```

`/etc/vixygrey-server/config/restic/excludes` excludes live database files (`/srv/forgejo/data/forgejo.db*`, `/srv/ntfy/*.db*`, `/srv/sftpgo/*.db*`, `/srv/linkding/*.sqlite3*`, `/srv/freshrss/**/*.sqlite*`, `/srv/syncthing/**/*.db*`, `/srv/ente/postgres/*`, `/srv/stalwart/data/*`) and `/etc/vixygrey-server/secrets/*`.

### 5.2 Health and Maintenance Systemd Units (`host/systemd/`)

- **`notify-ntfy@.service`:** Triggered by `OnFailure=notify-ntfy@%n.service`; posts unit failure details to `http://127.0.0.1:2586/alerts` with high priority.
- **`disk-check.{service,timer}`:** Every 6 hours; alerts `http://127.0.0.1:2586/alerts` and publishes `VixygreyServer/DiskUsagePercent` if `/` or `/srv` exceeds `75%`.
- **`cert-check.{service,timer}`:** Daily; probes TLS certs on `127.0.0.1:443` (per-hostname SNI) and `127.0.0.1:993` (`mail.${DOMAIN_NAME}`) with `openssl x509 -checkend 1209600`; alerts if < 14 days remain.
- **`podman-prune.{service,timer}`:** Weekly (`Sun 05:00 UTC`); runs `podman image prune -af`.

### 5.3 Operator Scripts (`scripts/`)

1. **`scripts/gen-wireguard.sh`:** Generates server + peer WireGuard keypairs once into `.secrets/wireguard/` and writes all rendered private-key-bearing client profiles strictly into `.secrets/clients/` (never mixed into tracked `clients/`).
2. **`scripts/seed-secrets.sh`:**
   - Seeds `/vixygrey-server/*` `SecureString` parameters (`--no-overwrite` default; `--force` to rotate), including first-run app admin credentials and bcrypt hashes (`ntfy`, `syncthing`).
   - Automates AWS SES SigV4 SMTP password derivation for `ses-smtp-relay` using the region-specific HMAC-SHA256 algorithm (`us-west-2`) and uploads `ses_smtp_user` + `ses_smtp_password` directly to SSM.
   - **Zero scrollback exposure for restic password:** Pipes the generated restic password directly to the operator's secret manager CLI (or writes it to a `0600` file under `.secrets/restic-escrow.txt` with a reminder to move it to offline escrow and shred the file), never printing it to stdout/scrollback.
3. **`scripts/deploy-host.sh`:** Runs `cdk deploy` and triggers `aws ssm send-command` on the instance to pull `/vixygrey-server/bundle/s3-uri` and execute `/opt/vixygrey-server/host/bootstrap.sh` without replacing the instance.
4. **`scripts/verify.sh`:** Automates public DNS checks (`1.1.1.1`), split-horizon DNS checks (`10.8.0.1`) across all `serviceHostnames`, external `nmap` 8-port verification, `nftables` reload + container reachability check, off-VPN (`404`) vs on-VPN (`200`/`302`) admin path checks, TLS validity, Chrony sync check, and CloudWatch `VixygreyServer/BackupSuccess` check.
5. **`scripts/check-privacy.sh` & `.githooks/pre-commit`:** Blocks commits containing non-placeholder AWS account IDs (anything other than `123456789012`), non-placeholder hosted zone IDs, private key blocks, or unapproved real domains.

### 5.4 Staging Environment and IAM Identity Center Governance

- **Pre-Production Testing:** `cdk/config.staging.json` (gitignored) allows deploying `VixygreyServerStack` and `VixygreyServerReplicaStack` to a separate staging account or subdomain to validate CDK changes and `bootstrap.sh` before production rollout, then tearing down staging.
- **IAM Identity Center (`BedrockInvoke`):** When `ssoInstanceArn` is provided in config, an optional `SsoBedrockConstruct` synthesizes `sso.CfnPermissionSet` granting `bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream`, `bedrock:Converse`, and `bedrock:ConverseStream` on target inference-profile and foundation-model ARNs in `bedrockRegions`. When Identity Center lives in a separate management account, `clients/desktop/bedrock-permission-set.json` provides the exact auditable inline policy for manual/IaC deployment there.
