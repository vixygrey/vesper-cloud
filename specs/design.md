# System Design Specification (SDS)

- **Project:** `vixygrey-server`
- **Status:** Baseline (Rev 3 + Design Review Remediation + ADR-0018 Rust Tooling + ADR-0019 File Storage via `rclone crypt`)
- **Target Region:** `us-west-2` (primary), `us-east-2` (photo and drive replicas)
- **Precedence:** Normative for implementation (see [`AGENTS.md`](../AGENTS.md) §5)
- **Container Runtime:** Rootful **Podman 4.9** systemd Quadlets on Ubuntu 24.04 LTS (never Docker)
- **References:** [`specs/requirements.md`](./requirements.md), [`specs/adr/README.md`](./adr/README.md), [`OVERVIEW.md`](../OVERVIEW.md)

---

## 1. System Topology and Trust Boundaries

### 1.1 Network and Trust Zones

| Zone | Network / Interface | Permitted Traffic | Enforcement Layers |
|---|---|---|---|
| **Public Edge** | Internet -> Elastic IP (uplink ENI, e.g. `ens5`) | TCP `22` (Forgejo rootless Git SSH, rate-limited), `25`, `80`, `443` (TCP only), `465`, `587`, `993`; UDP `51820` (WireGuard) | 1. AWS Security Group (8 rules, IPv4 only)<br>2. Host `nftables` (`inet vixygrey_server`: `input` for UDP `51820`; `forward` DNAT allowlist for container ports)<br>3. Caddy public-path allowlists<br>4. Socket bind address (`<private-ip>:22 -> 2222` for Forgejo) |
| **VPN Plane** | WireGuard `wg0` (`10.8.0.0/24`, server `10.8.0.1`) | Host SSH (`10.8.0.1:22`), Blocky DNS (`10.8.0.1:53`), Caddy admin routes (`remote_ip 10.8.0.0/24`) | 1. Encrypted WireGuard tunnel<br>2. `nftables` (`iifname "wg0" ip saddr 10.8.0.0/24 accept`)<br>3. Uplink-only masquerade (never NATs `wg0 -> podman*`, preserving `10.8.0.x` to Caddy)<br>4. Socket bind address (`10.8.0.1`)<br>5. Blocky split-horizon DNS -> `10.8.0.1`<br>6. Caddy `@vpn remote_ip 10.8.0.0/24` |
| **Container Bridge** | Podman `selfhosted.network` (`10.89.0.0/24`, gateway `10.89.0.1`) | East-west HTTP between Caddy and web containers; Postgres `:5432` to `ente-museum`; internal SMTP `:587` to `stalwart`; container DNS to aardvark-dns (`10.89.0.1:53`) | Rootful Podman netavark bridge; `nftables` `input` permits containers **only** to `10.89.0.1:53` (blocked from `10.8.0.1:22`); `127.0.0.1:2586` loopback publish for host -> ntfy alerts |
| **AWS Control Plane & Direct Client S3** | IAM + VPC S3 Gateway Endpoint + IMDSv2 (host); direct HTTPS + `rclone crypt` (devices) | Host: S3 R/W on server buckets (`ente-photos`, `mail-blobs`, `ec2-backups`), SSM reads, Route 53 `_acme-challenge` TXT, CloudWatch metrics. Devices: Bedrock + encrypted S3 (`-drive`, `-archive`) via IAM Identity Center | `EC2-VixygreyServer-Role` has explicit `Deny` on S3 version deletion and **zero** access to `-drive`, `-drive-replica`, `-archive`, or `-ente-photos-replica`; IMDSv2 hop limit `2` |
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
        Caddy["Caddy (:80/tcp, :443/tcp)"]
        ForgejoSsh["Forgejo Rootless SSH (<private-ip>:22 -> 2222)"]
        StalwartMail["Stalwart 1.x (:25, :465, :587, :993)"]

        subgraph Bridge["Podman Bridge: selfhosted.network (10.89.0.0/24)"]
            ForgejoHttp["forgejo:3000"]
            StalwartHttp["stalwart:8080 / :587"]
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
    VpnPeer -->|"HTTPS to 10.8.0.1:443 (src 10.8.0.x preserved)"| Caddy
    PubUser -->|"HTTPS to EIP:443 (public paths only)"| Caddy
    PubUser -->|"Git SSH to EIP:22 (rate-limited)"| ForgejoSsh
    ExtMTA -->|"SMTP :25"| StalwartMail

    Caddy --> ForgejoHttp
    Caddy --> StalwartHttp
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
                                       // ["mail","git","photos","photos-api","albums","ntfy","rss","links","autoconfig"]
  readonly bedrockRegions: string[];   // e.g. ["us-west-2", "us-east-1", "us-east-2"]
  readonly monthlyCostBudgetUsd: number;      // default: 50
  readonly monthlyBedrockBudgetUsd: number;   // default: 50
  readonly vpnPeers: VpnPeerConfig[];
  readonly createEnteS3IamUser?: boolean;     // fallback flag (ADR-0003), default false
  readonly createStalwartIamUsers?: boolean;  // fallback flag (ADR-0002, ADR-0009), default false
  readonly createPhoneDriveIamUser?: boolean; // documented fallback exception (ADR-0019), default false
  readonly dmarcPolicy?: 'none' | 'quarantine' | 'reject'; // start "none" during warm-up
  readonly enableMailDnsRecords?: boolean;    // Phase 1: false (A records only); Phase 2: true (MX/SPF/DMARC/SRV/SES)
  readonly ssoInstanceArn?: string;           // optional: if set, synthesize BedrockInvoke, DriveSync & ArchiveWrite permission sets
}

Validation rules enforced in `loadConfig()`:
- `bucketPrefix` matches `/^[a-z0-9][a-z0-9-]{2,28}[a-z0-9]$/` (lowercase, no dots, no domain substring).
- `serviceHostnames` is non-empty and deduplicated; both `DnsRecordsConstruct` (Route 53) and `host.env` -> Blocky consume this exact array so public and split-horizon DNS never drift.

### 2.2 Multi-Stack Entrypoint (`cdk/bin/app.ts`)

1. `VixygreyServerReplicaStack` in `env: { account: config.accountId, region: config.replicaRegion }` (`us-east-2`):
   - Provisions `${config.bucketPrefix}-ente-photos-replica` and `${config.bucketPrefix}-drive-replica` (ADR-0012, ADR-0019).
2. `VixygreyServerStack` in `env: { account: config.accountId, region: config.awsRegion }` (`us-west-2`):
   - `mainStack.addDependency(replicaStack)` ensures both replica buckets exist before primary replication rules are attached.
   - Composes the constructs described in §2.3 through §2.11.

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

All five primary buckets enforce `BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`, `enforceSSL: true`, `versioned: true`, `RemovalPolicy.RETAIN`, and incomplete multipart abort at `7 days`:

| Construct Property | Bucket Name | Principal Access | Lifecycle & Extra Configuration |
|---|---|---|---|
| `entePhotosBucket` | `${bucketPrefix}-ente-photos` | EC2 role (or `ente-s3` fallback) | Noncurrent expire `30d`; CORS (`GET`, `PUT`, `POST`, `DELETE`, `HEAD` from `https://photos.${domainName}`, `https://albums.${domainName}`; `allowedHeaders: ['*']`; `exposedHeaders: ['ETag']`; `maxAge: 3000`); S3 CRR to `us-east-2` |
| `mailBlobsBucket` | `${bucketPrefix}-mail-blobs` | EC2 role (or `stalwart-s3` fallback) | Noncurrent expire `30d`; S3 Standard |
| `backupsBucket` | `${bucketPrefix}-ec2-backups` | EC2 role | Noncurrent expire `30d`; S3 Standard only (no Glacier transitions) |
| `driveBucket` | `${bucketPrefix}-drive` | **Desktop/Phone (`DriveSync`) ONLY; zero EC2 role access** | Day-0 transition to `INTELLIGENT_TIERING`; noncurrent expire `30d`; no CORS; S3 CRR to `${bucketPrefix}-drive-replica` as `INTELLIGENT_TIERING` (`ADR-0019`) |
| `archiveBucket` | `${bucketPrefix}-archive` | **Desktop (`ArchiveWrite`) ONLY; zero EC2 or phone access** | **S3 Object Lock** enabled at creation (`objectLockEnabled: true`, `objectLockDefaultRetention: ObjectLockRetention.governance(Duration.days(365))`); direct `DEEP_ARCHIVE` uploads; noncurrent expire `366d`; no CRR by default (`ADR-0019`) |

#### Replica Buckets (`us-east-2`) and Cross-Region Replication (`ADR-0012`, `ADR-0019`)

- `VixygreyServerReplicaStack` creates both `${bucketPrefix}-ente-photos-replica` and `${bucketPrefix}-drive-replica` with `versioned: true`, `S3_MANAGED`, `BLOCK_ALL`, `enforceSSL: true`, `RETAIN`, and `noncurrentVersionExpiration: 90 days`.
- `StorageConstruct` creates dedicated `s3.amazonaws.com` service roles (`EntePhotosReplicationRole` and `DriveReplicationRole`), each scoped strictly to its primary/replica pair:
  - `s3:GetReplicationConfiguration`, `s3:ListBucket` on primary bucket.
  - `s3:GetObjectVersionForReplication`, `s3:GetObjectVersionAcl`, `s3:GetObjectVersionTagging` on primary bucket `/*`.
  - `s3:ReplicateObject`, `s3:ReplicateTags`, `s3:ObjectOwnerOverrideToBucketOwner` on replica bucket `/*` (never `s3:ReplicateDelete`).
- Both replication rules set `Status: 'Enabled'`, `Priority: 1`, `Filter: { Prefix: '' }`, and `DeleteMarkerReplication: { Status: 'Disabled' }`. The drive replication destination sets `StorageClass: 'INTELLIGENT_TIERING'`.
- Neither `EC2-VixygreyServer-Role` nor device permission sets (`DriveSync`, `ArchiveWrite`, `phone-drive`) have any permissions on either replica bucket.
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
| `/vixygrey-server/freshrss/admin_password` | FreshRSS first-run admin password | `/etc/vixygrey-server/secrets/freshrss.env` |
| `/vixygrey-server/linkding/superuser_password` | Linkding superuser password (`LD_SUPERUSER_PASSWORD`) | `/etc/vixygrey-server/secrets/linkding.env` |
| `/vixygrey-server/ente/db_password` | Postgres `ente` user password | `postgres.env` + `museum.yaml` |
| `/vixygrey-server/ente/key_encryption` | Ente 32-byte base64 encryption key | `/etc/vixygrey-server/secrets/museum.yaml` |
| `/vixygrey-server/ente/key_hash` | Ente 64-byte base64 hash key | `/etc/vixygrey-server/secrets/museum.yaml` |
| `/vixygrey-server/ente/jwt_secret` | Ente 32-byte base64 JWT secret | `/etc/vixygrey-server/secrets/museum.yaml` |
| `/vixygrey-server/ente/smtp_password` | Ente internal SMTP password | `museum.yaml` + Stalwart `plan.ndjson` |
| `/vixygrey-server/ssh/host_ed25519_key` | Persisted host SSH Ed25519 private key | `/etc/ssh/ssh_host_ed25519_key` |

#### Scoped IAM Users

- `ses-smtp-relay`: Always created. Inline policy permitting `ses:SendRawEmail` and `ses:SendEmail` on `arn:aws:ses:${sesRegion}:${account}:identity/${domainName}`. Access keys are created outside CloudFormation by `scripts/seed-secrets.sh`, which derives the region-specific SigV4 SES SMTP password and uploads both to SSM.
- Optional single-purpose fallback users (feature-flagged per ADR-0002, ADR-0003, ADR-0009, ADR-0019): `stalwart-s3` (R/W on `${bucketPrefix}-mail-blobs`), `stalwart-acme` (condition-scoped Route 53 `_acme-challenge.*` TXT), `ente-s3` (R/W on `${bucketPrefix}-ente-photos`), and `vixygrey-server-phone-drive` (documented mobile fallback exception scoped strictly to the `DriveSync` policy on `${bucketPrefix}-drive`, zero archive or replica access).
### 2.6 `ConfigBundleConstruct` (`cdk/lib/constructs/config-bundle.ts`)

- Packages `host/` as an `s3_assets.Asset` and grants read to `EC2-VixygreyServer-Role`.
- Writes `s3://${asset.s3BucketName}/${asset.s3ObjectKey}` to SSM `StringParameter` `/vixygrey-server/bundle/s3-uri`, its archive SHA-256 digest to `/vixygrey-server/bundle/sha256`, and non-secret host metadata (including `SRV_VOLUME_ID` and `SERVICE_HOSTNAMES`) to `/vixygrey-server/config/host-env`.
- **Non-replacing config deploys:** Because UserData never interpolates `asset.s3ObjectKey` or `asset.assetHash`, edits under `host/` never modify the LaunchTemplate or replace the EC2 instance. An `AwsCustomResource` (or `scripts/deploy-host.sh`) invokes `ssm:SendCommand` (`AWS-RunShellScript`) on the running instance to run `vixygrey-agent bundle fetch` and `/opt/vixygrey-server/host/bootstrap.sh`.
### 2.7 `ComputeConstruct` (`cdk/lib/constructs/compute.ts`)

#### IAM Instance Role (`EC2-VixygreyServer-Role`)

1. **Managed Policy:** `AmazonSSMManagedInstanceCore`.
2. **Server-Accessed Primary S3 Buckets Read/Write (3 buckets only):**
   - `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload` on `${bucketPrefix}-{ente-photos,mail-blobs,ec2-backups}/*` only.
   - `s3:ListBucket`, `s3:ListBucketMultipartUploads`, `s3:GetBucketLocation` on those three bucket ARNs only.
   - **Zero access** to `${bucketPrefix}-drive`, `${bucketPrefix}-drive-replica`, `${bucketPrefix}-archive`, or `${bucketPrefix}-ente-photos-replica` (`ADR-0019`).
3. **Explicit S3 Version-Purge and Tamper Deny:**
   - `Effect: Deny` for `s3:DeleteObjectVersion`, `s3:PutBucketVersioning`, `s3:PutLifecycleConfiguration`, `s3:PutBucketPolicy`, `s3:DeleteBucket` on `${bucketPrefix}-{ente-photos,mail-blobs,ec2-backups}` and `/*`.
4. **SSM Parameter Store Secrets (dual-ARN grant):**
   - `ssm:GetParameter`, `ssm:GetParameters`, `ssm:GetParametersByPath` on **both**:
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

- **Launch Template:** `t4g.medium`, Ubuntu 24.04 ARM64 SSM AMI, `requireImdsv2: true`, `httpPutResponseHopLimit: 2`, `instanceMetadataTags: 'enabled'` (so UserData reads `VixygreyAgentUrl` and `VixygreyAgentSha256` via IMDSv2 without replacing the instance when the agent updates), `creditSpecification: UNLIMITED`, encrypted 20 GB `gp3` root volume (`/dev/sda1`, `deleteOnTermination: true`).
- **Instance Tags for Agent Delivery:** CDK attaches `VixygreyAgentUrl` and `VixygreyAgentSha256` pointing to the pinned `aarch64-unknown-linux-musl` GitHub release of `vixygrey-agent`. Changing these tags updates EC2 tags in place with zero instance replacement.
- **Standalone `/srv` Data Volume (`ec2.Volume` + `ec2.CfnVolumeAttachment`):** 40 GB `gp3`, encrypted, `RemovalPolicy.RETAIN`, tagged `Name: vixygrey-server-srv` and `DlmSnapshot: daily`, attached at `/dev/sdf`. Its volume ID (`vol-...`) is exported into `/vixygrey-server/config/host-env` so `vixygrey-agent host facts` resolves `/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol<id-without-hyphen>` deterministically.
- **Constant UserData Loader (`< 2 KB`, zero AWS CLI, never changes across `host/` edits or agent bumps):**
  ```bash
  #!/usr/bin/env bash
  set -euo pipefail
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq curl ca-certificates

  IMDS_TOKEN="$(curl -fsS -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")"
  AGENT_URL="$(curl -fsS -H "X-aws-ec2-metadata-token: ${IMDS_TOKEN}" http://169.254.169.254/latest/meta-data/tags/instance/VixygreyAgentUrl)"
  AGENT_SHA="$(curl -fsS -H "X-aws-ec2-metadata-token: ${IMDS_TOKEN}" http://169.254.169.254/latest/meta-data/tags/instance/VixygreyAgentSha256)"

  TMP_AGENT="$(mktemp /tmp/vixygrey-agent.XXXXXX)"
  curl -fsSL "${AGENT_URL}" -o "${TMP_AGENT}"
  printf '%s  %s\n' "${AGENT_SHA}" "${TMP_AGENT}" | sha256sum -c -
  install -m 0755 -o root -g root "${TMP_AGENT}" /usr/local/bin/vixygrey-agent
  rm -f "${TMP_AGENT}"

  /usr/local/bin/vixygrey-agent bundle fetch
  chmod +x /opt/vixygrey-server/host/bootstrap.sh
  /opt/vixygrey-server/host/bootstrap.sh
  ```

### 2.8 `DnsMailConstruct` (`cdk/lib/constructs/dns-mail.ts`)

- Looks up the existing zone via `route53.HostedZone.fromLookup(this, 'Zone', { domainName })`.
- **Phase 1 (Always provisioned):** Creates `A` records (`TTL: 300s` -> Elastic IP) for every hostname in `config.serviceHostnames` (`mail`, `git`, `photos`, `photos-api`, `albums`, `ntfy`, `rss`, `links`, `autoconfig`) so Phase 1 Caddy ACME (`git.`, `ntfy.`) works immediately.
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

### 2.11 IAM Identity Center Device Permission Sets (`cdk/lib/constructs/sso-device-access.ts`, ADR-0004, ADR-0019)

When `ssoInstanceArn` is provided in config, CDK synthesizes three least-privilege `sso.CfnPermissionSet` resources alongside auditable JSON policy templates under `clients/desktop/` (for accounts where IAM Identity Center lives in a separate management account):

| Permission Set | Allow Actions & Resources | Explicit Deny Actions | Consumers |
|---|---|---|---|
| `BedrockInvoke` | `bedrock:InvokeModel`, `InvokeModelWithResponseStream`, `Converse`, `ConverseStream` on target inference-profile and foundation-model ARNs in `bedrockRegions` | — | Desktop AI harnesses (`ADR-0004`) |
| `DriveSync` | `s3:ListBucket`, `s3:ListBucketMultipartUploads` on `${bucketPrefix}-drive`; `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload` on `${bucketPrefix}-drive/*` | `s3:DeleteObjectVersion`, `s3:PutBucket*`, `s3:PutLifecycleConfiguration`, `s3:PutBucketVersioning` | Desktop `rclone` SSO profile; Phone Termux SSO device-code login (or `vixygrey-server-phone-drive` fallback IAM user) |
| `ArchiveWrite` | `s3:ListBucket` on `${bucketPrefix}-archive`; `s3:PutObject`, `s3:GetObject`, `s3:RestoreObject`, `s3:AbortMultipartUpload` on `${bucketPrefix}-archive/*` | `s3:DeleteObject*`, `s3:PutObjectRetention`, `s3:BypassGovernanceRetention`, `s3:PutBucket*` | Desktop `rclone` archive profile only (never phone or EC2) |

---
## 3. Host Bootstrap and OS Hardening (`host/`)

### 3.1 Idempotent Bootstrap Pipeline (`host/bootstrap.sh`)

`bootstrap.sh` invokes `/usr/local/bin/vixygrey-agent host facts` and `/usr/local/bin/vixygrey-agent secrets render` for all AWS API, metadata, and strict template-rendering work, keeping bash solely for OS orchestration across 10 idempotent stages (zero AWS CLI or `envsubst` required):

1. **Stage 1: Packages, Binary Manifest, & Time Sync (Chrony)**
   - Installs `podman`, `uidmap`, `slirp4netns`, `aardvark-dns`, `netavark`, `wireguard-tools`, `nftables`, `restic` (retained as independent secondary verifier for `rustic`), `sqlite3`, `zstd`, `jq`, `chrony`, `unattended-upgrades`, `apt-listchanges`.
   - Installs pinned ARM64 non-apt binaries (`rustic`, `youki`) from `host/manifest/binaries.toml` via fail-closed SHA-256 verification (§3.5, `NFR-SEC-005`).
   - Configures `/etc/chrony/sources.d/amazon-time-sync.sources` with `server 169.254.169.123 prefer iburst minpoll 4 maxpoll 4`, restarts `chrony`, and verifies synchronization.
   - Explicitly disables `podman-auto-update.timer` (`systemctl disable --now podman-auto-update.timer`, ADR-0017).
2. **Stage 2: Deterministic `/srv` Volume Mount & 2 GiB Swap**
   - Resolves the attached 40 GB EBS volume deterministically via `/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${SRV_VOLUME_ID//-}` (waits up to 30 s for udev symlink).
   - Formats with `mkfs.ext4 -L vixygrey-srv` **only if `blkid` finds no existing filesystem**.
   - Persists `LABEL=vixygrey-srv /srv ext4 defaults,noatime,nofail 0 2` in `/etc/fstab` and mounts `/srv`.
   - Creates 2 GiB `/swapfile` (`chmod 0600`, `mkswap`, `swapon`) if absent.
3. **Stage 3: State vs Config Directory Separation**
   - **Stateful data (`/srv` only):** `/srv/{caddy/data,caddy/config,forgejo,ntfy,stalwart/etc,stalwart/data,ente/postgres,freshrss,linkding,_dumps}`.
   - **Rebuildable rendered configs (`/etc/vixygrey-server/config` & `/etc/rustic`):** `/etc/vixygrey-server/config/{caddy,blocky,forgejo,ntfy,stalwart}`, `/etc/rustic/vixygrey-server.toml` (`chmod 0755`).
   - **Secrets (`/etc/vixygrey-server/secrets`):** `chmod 0700 root:root`.
   - Applies container UID/GID ownership (e.g., `1000:1000` for Forgejo rootless; `2000:2000` for Stalwart 1.x; `70:70` for Postgres Alpine).
4. **Stage 4: Sysctl, Journald Privacy Cap, and Unattended Upgrades**
   - Installs `/etc/sysctl.d/99-vixygrey-server.conf` (`net.ipv4.ip_forward = 1`, `net.ipv4.conf.all.src_valid_mark = 1`, `vm.swappiness = 10`).
   - Installs `/etc/systemd/journald.conf.d/10-vixygrey-server.conf` (`SystemMaxUse=256M`, `MaxRetentionSec=14d`) and reloads `systemd-journald`.
   - Configures `unattended-upgrades` with `Automatic-Reboot "true"` and `Automatic-Reboot-Time "05:30"` (well outside the `03:15` backup and `04:00` DLM snapshot windows).
5. **Stage 5: Secret Fetching & Strict Template Rendering (`vixygrey-agent`)**
   - Invokes `vixygrey-agent host facts` and `vixygrey-agent secrets render` (paginated recursive decrypted `GetParametersByPath /vixygrey-server`).
   - Enforces per-template variable allowlists: any undefined or undeclared variable aborts bootstrap immediately without writing partial files.
   - Atomically writes `0600 root:root` secret files under `/etc/vixygrey-server/secrets/` (`restic.password`, `forgejo.env`, `ntfy-alert.env`, `ntfy-server.yml`, `stalwart.env`, `stalwart-plan.ndjson`, `freshrss.env`, `linkding.env`, `postgres.env`, `museum.yaml`), `/etc/vixygrey-server/host.env`, `/etc/rustic/vixygrey-server.toml`, and all rendered service configs under `/etc/vixygrey-server/config/`.
6. **Stage 6: WireGuard (`wg0`)**
   - Renders `/etc/wireguard/wg0.conf` (`0600 root:root`).
7. **Stage 7: Host `sshd` Rebind to `10.8.0.1:22`**
   - Disables Ubuntu 24.04 socket activation (`systemctl disable --now ssh.socket`), installs `/etc/ssh/sshd_config.d/10-vixygrey-server.conf` (`ListenAddress 10.8.0.1`, `Port 22`, key-only auth, `PermitRootLogin no`), installs `ssh.service` drop-in ordering `After=wg-quick@wg0.service` and `Requires=wg-quick@wg0.service`, optionally restores persisted Ed25519 host key from SSM, and enables `ssh.service`.
8. **Stage 8: Isolated Host Firewall (`nftables`)**
  - `vixygrey-agent secrets render` renders `host/nftables/selfhost.nft.tmpl` (interpolating `${UPLINK_IFACE}`) to `/etc/nftables.d/vixygrey-server.nft`.
  - Replaces `/etc/nftables.conf` so it **never** executes a global `flush ruleset`; it only includes `/etc/nftables.d/vixygrey-server.nft`, which deletes and recreates `table inet vixygrey_server` alone, leaving Podman/netavark's `netavark` table untouched across reloads and restarts.
9. **Stage 9: Render and Install Podman Quadlets (with Forgejo Drop-in)**
  - Copies static `host/quadlets/*.{network,container}` to `/etc/containers/systemd/`.
  - `vixygrey-agent secrets render` renders any `host/quadlets/*.tmpl` files and `/etc/containers/systemd/forgejo.container.d/10-publish.conf` (`PublishPort=${PRIVATE_IP}:22:2222/tcp`) so private IP changes on instance replacement are handled cleanly with zero literal `${...}` remnants.
  - Runs `/usr/libexec/podman/quadlet -dryrun` as a pre-reload sanity check, then `systemctl daemon-reload` and starts active phase units.
10. **Stage 10: Systemd Maintenance & Health Timers**
    - Installs `host/systemd/*.{service,timer}` and `host/sbin/*.sh`, enables `backup.timer`, `disk-check.timer`, `cert-check.timer`, and `podman-prune.timer`.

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

        # WireGuard VPN peers (10.8.0.0/24) for host sshd, Blocky DNS, and Caddy admin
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

### 3.4 Rust Host Agent (`agent/`, `vixygrey-agent`, ADR-0018 C3)

The `agent/` Cargo workspace produces one static binary (`vixygrey-agent`) compiled for `aarch64-unknown-linux-musl` using `rustls` only (no OpenSSL dependency) and the AWS SDK for Rust (`aws-config`, `aws-sdk-ssm`, `aws-sdk-s3`, `aws-sdk-cloudwatch`).

| Subcommand | Behavior |
|---|---|
| `vixygrey-agent bundle fetch` | Reads `/vixygrey-server/bundle/s3-uri` and `/vixygrey-server/bundle/sha256` from SSM, streams the zip from S3 to a temp file, verifies SHA-256 (failing closed on mismatch), and atomically replaces `/opt/vixygrey-server/host`. |
| `vixygrey-agent secrets render` | Fetches all parameters under `/vixygrey-server` via paginated recursive `GetParametersByPath` (`with_decryption(true)`), merges IMDS/host facts, renders each template strictly against its declared variable allowlist (failing closed on any undefined or undeclared variable), writes outputs via temp-file + `fsync` + `rename` with explicit permissions (`0600 root:root` for secrets), and writes `/etc/vixygrey-server/host.env`. |
| `vixygrey-agent host facts` | Resolves `PRIVATE_IP` (IMDSv2), `UPLINK_IFACE` (Linux default IPv4 route), `/srv` EBS device path (`/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_<vol-id>`), and `HOSTED_ZONE_ID` (JSON or env output). |
| `vixygrey-agent metric put --name <metric> --value <num>` | Publishes custom CloudWatch metrics to namespace `VixygreyServer` (`BackupSuccess`, `DiskUsagePercent`), replacing `aws cloudwatch put-metric-data`. |
| `vixygrey-agent notify --priority <low|default|high> --title <title> --message <msg>` | Loads the bearer token from `0600 /etc/vixygrey-server/secrets/ntfy-alert.env` and posts to loopback `http://127.0.0.1:2586/alerts` with bounded timeouts. |

Security and quality invariants for `agent/`:
- All secret types wrap strings in a newtype whose `Debug` and `Display` implementations emit `[REDACTED]`.
- GitHub Actions CI runs `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, `cargo deny check` (advisories, licenses, bans), and `cargo audit`.
- Tagging an agent release triggers a reproducible `aarch64-unknown-linux-musl` release workflow attaching the binary and its `.sha256` checksum to a GitHub Release; Renovate tracks Cargo crate updates.

### 3.5 Non-Apt Binary Supply-Chain Manifest (`host/manifest/binaries.toml`, NFR-SEC-005)

Every non-apt binary installed on the host (`rustic`, `youki`, `vixygrey-agent`) is pinned in `host/manifest/binaries.toml`:

```toml
[[binary]]
name = "rustic"
version = "<exact-semver>"
target = "aarch64-unknown-linux-musl"
url = "https://github.com/rustic-rs/rustic/releases/download/v<exact-semver>/rustic-v<exact-semver>-aarch64-unknown-linux-musl.tar.gz"
sha256 = "<64-hex-sha256>"
install_path = "/usr/local/bin/rustic"

[[binary]]
name = "youki"
version = "<exact-semver>"
target = "aarch64-unknown-linux-gnu"
url = "https://github.com/youki-dev/youki/releases/download/v<exact-semver>/youki-<exact-semver>-aarch64-gnu.tar.gz"
sha256 = "<64-hex-sha256>"
install_path = "/usr/local/bin/youki"
```

The manifest installer (`host/sbin/install-manifest-binaries.sh`) parses each entry, skips unchanged binaries whose installed SHA-256 already matches, downloads into a temporary directory, verifies the exact SHA-256 checksum (failing closed with non-zero exit if mismatched), and installs atomically with `0755 root:root`. Renovate tracks manifest version bumps via a custom regex manager PR.

---

## 4. Podman Quadlets, Image Pinning, and Service Configurations

### 4.1 Common Quadlet Contract, OCI Runtime Policy, and Image Pinning Matrix (ADR-0017, ADR-0018)

- All web services attach to `selfhosted.network` (`Subnet=10.89.0.0/24`, `Gateway=10.89.0.1`).
- Every `.container` unit sets `OnFailure=notify-ntfy@%n.service` (except `ntfy.container` to prevent self-recursion), `NoNewPrivileges=true`, `DropCapability=ALL`, `PodmanArgs=--memory=<limit>`, `Restart=on-failure`, `RestartSec=5s`, and **omits** `AutoUpdate=registry` and `:Z`.
- Every `Image=` line pins `<registry>/<repo>:<exact-version>@sha256:<digest>` (resolved at implementation time and kept current by Renovate PRs).
- **OCI Runtime (ADR-0018 C4):** `crun` stays Podman's default runtime until `youki` (installed via `host/manifest/binaries.toml`) passes the Phase 5 7-day staging soak (`T5.7`). Once promoted via `/etc/containers/containers.conf` (`[engine]\nruntime = "youki"`), any incompatible container keeps a documented per-unit `PodmanArgs=--runtime=crun` override.
- Evaluate `UserNS=auto` per container during phase gates so each container gets an isolated host UID range where compatible with bind-mounted `/srv` volumes.

| Service | Quadlet | Image (Pin exact version + `@sha256:...` via Renovate) | Ports / Bind | Mem Cap | Notes |
|---|---|---|---|---|---|
| **Reverse Proxy** | `caddy.container` *(current / fallback)* or `ferron.container` *(gated PoC)* | `docker.io/library/caddy:2.11.9-alpine` *(Ferron image pinned if PoC passes)* | `80:80/tcp`, `443:443/tcp` (TCP only) | `64m`* | `AddCapability=NET_BIND_SERVICE`; access logs disabled; update cap if Ferron PoC requires > 64m |
| **Blocky** | `blocky.container` | `ghcr.io/0xerr0r/blocky:v0.38.0` | `10.8.0.1:53:53/udp`, `10.8.0.1:53:53/tcp` | `160m`* | `Requires=wg-quick@wg0.service`; `ReadOnly=true`; tune to `256m` or OISD small after Phase 1 measurement |
| **Forgejo** | `forgejo.container` + `10-publish.conf` | `codeberg.org/forgejo/forgejo:15.0.12-rootless` | `${PRIVATE_IP}:22:2222/tcp` (drop-in); `:3000` internal | `384m` | UID `1000`, **zero** `AddCapability`, built-in Go SSH on `2222` |
| **ntfy** | `ntfy.container` | `docker.io/binwiederhier/ntfy:v2.38.4` | `127.0.0.1:2586:80/tcp` (loopback alerts); `:80` internal | `48m` | `ReadOnly=true`; declarative `auth-users`, `auth-access`, `auth-tokens` |
| **Stalwart** | `stalwart.container` | `docker.io/stalwartlabs/stalwart:v1.2.4` | `25:25`, `465:465`, `587:587`, `993:993` TCP; `:8080` internal | `384m` | `Init=true`, UID/GID `2000`, `/etc/stalwart` + `/var/lib/stalwart`, declarative NDJSON plan, online checkpoint backup |
| **FreshRSS** | `freshrss.container` | `docker.io/freshrss/freshrss:1.31.0` | `:80` internal | `128m` | SQLite `/srv/freshrss`; Google Reader API |
| **Linkding** | `linkding.container` | `docker.io/sissbruecker/linkding:1.47.0-alpine` | `:9090` internal | `192m` | SQLite `/srv/linkding`; `/admin*` VPN-only |
| **Postgres** | `postgres.container` | `docker.io/library/postgres:16.15-alpine` | `:5432` internal only | `256m` | `/srv/ente/postgres`; `pg_dumpall` nightly |
| **Ente Server** | `ente-museum.container` | `ghcr.io/ente/server:<exact-tag>` | `:8080` internal | `192m` | Current `ghcr.io/ente/` org; tests IMDSv2 first (ADR-0003) |
| **Ente Web** | `ente-web.container` | `ghcr.io/ente/web:<exact-tag>` | `:3000`, `:3002` internal | `96m` | Current `ghcr.io/ente/` org; `ENTE_API_ORIGIN=https://photos-api.${DOMAIN_NAME}` |

### 4.2 Blocky Split-Horizon DNS (`blocky.container`, `/etc/vixygrey-server/config/blocky/config.yml`)

- Mounted read-only from `/etc/vixygrey-server/config/blocky/config.yml:/app/config.yml:ro` (no config under `/srv`).
- `vixygrey-agent secrets render` generates `customDNS.mapping` directly from `SERVICE_HOSTNAMES` so every hostname in Route 53 (`mail`, `git`, `photos`, `photos-api`, `albums`, `ntfy`, `rss`, `links`, `autoconfig`) resolves to `10.8.0.1`.
- Upstreams: `https://dns.quad9.net/dns-query`, `https://cloudflare-dns.com/dns-query`; bootstrap DNS `9.9.9.9`, `1.1.1.1`.
- Blocklists: StevenBlack + OISD (`small` or `big` — measure RSS under `podman stats` in Phase 1 and adjust cap/list accordingly).

### 4.3 Reverse Proxy (Caddy Active / Ferron Deferred, ADR-0016, ADR-0018 C2)

- **Active implementation:** `caddy.container` (`/etc/vixygrey-server/config/caddy/Caddyfile`, full reference in Appendix A) remains live after the `T2.5.5` Ferron `2.8.1` PoC gate failed Criterion 8 (no offline config validation CLI; see `ADR-0018` `## Outcome`).
- **Routing table (proxy-agnostic contract):**
  - Publishes `80:80/tcp` and `443:443/tcp` only (no `443/udp`).
  - `git.${DOMAIN_NAME}`: gate `/admin*`, `/-/admin*` to `10.8.0.0/24` (else `404`); proxy to `forgejo:3000`.
  - `mail.${DOMAIN_NAME}`: redirect `/.well-known/caldav` -> `/dav/cal/` and `/.well-known/carddav` -> `/dav/card/`; allow only `/.well-known/*`, `/jmap*`, `/dav/*`, `/auth/*` off-VPN; gate all other routes to `10.8.0.0/24`; forward direct peer `X-Forwarded-For` to `stalwart:8080`.
  - `links.${DOMAIN_NAME}`: gate `/admin*` to `10.8.0.0/24`; proxy to `linkding:9090`.
  - Proxy `ntfy.` (`ntfy:80`), `autoconfig.` (`stalwart:8080`), `rss.` (`freshrss:80`), `photos-api.` (`ente-museum:8080`), `photos.` (`ente-web:3000`), and `albums.` (`ente-web:3002`).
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
    - **Internal App SMTP Accounts (`upsert` `Account`):** Provisions `forgejo@${DOMAIN_NAME}` and `ente@${DOMAIN_NAME}` with passwords from SSM so host apps can send notifications via `stalwart:587`.

### 4.7 FreshRSS and Linkding

- **FreshRSS (`1.31.0`):** `selfhosted.network:80`, SQLite `/srv/freshrss/data`, `ENABLE_ACCESS_LOG=0`, Google Reader API enabled, admin user initialized idempotently from `/etc/vixygrey-server/secrets/freshrss.env`.
- **Linkding (`1.47.0-alpine`):** `selfhosted.network:9090`, SQLite `/srv/linkding/db.sqlite3`, superuser created via `LD_SUPERUSER_NAME` / `LD_SUPERUSER_PASSWORD` from `/etc/vixygrey-server/secrets/linkding.env`.

### 4.8 Ente Photos Stack (`postgres`, `ente-museum`, `ente-web`)

- **`postgres.container` (`docker.io/library/postgres:16.15-alpine@sha256:...`):** Internal-only on `selfhosted.network:5432`, `/srv/ente/postgres`, `--memory=256m`, `EnvironmentFile=/etc/vixygrey-server/secrets/postgres.env`.
- **`ente-museum.container` (`ghcr.io/ente/server:<exact-tag>@sha256:...`):** Note updated `ghcr.io/ente/` path (old `ghcr.io/ente-io/` no longer resolves). `Requires=postgres.service`, `After=postgres.service`, `--memory=192m`, mounts `/etc/vixygrey-server/secrets/museum.yaml:/museum.yaml:ro`. Targets `${bucketPrefix}-ente-photos` in `us-west-2` (testing empty S3 credentials for IMDSv2 first per ADR-0003), `apps.public-albums: "https://albums.${DOMAIN_NAME}"`, SMTP via `stalwart:587`.
- **`ente-web.container` (`ghcr.io/ente/web:<exact-tag>@sha256:...`):** `Requires=ente-museum.service`, `After=ente-museum.service`, `--memory=96m`, sets runtime environment variable **`ENTE_API_ORIGIN=https://photos-api.${DOMAIN_NAME}`** (never build-time-only `NEXT_PUBLIC_*`). Exposes Photos on `:3000` and Albums on `:3002` internally to Caddy.

### 4.9 Client-Side Encrypted File Storage and Cold Archive (`rclone crypt`, ADR-0019)

Personal documents, on-demand video/media, and cold zipped archives bypass the EC2 host completely and talk directly to S3 over HTTPS using `rclone` (verified against `rclone v1.76.1`, AWS SDK for Go v2):

- **Two isolated crypt remotes (`clients/desktop/rclone.conf.example`):**
  - `drive-s3` (`type = s3`, `provider = AWS`, `env_auth = true`, `profile = vixygrey-drive`, `region = us-west-2`, `server_side_encryption = AES256`) wrapped by `drive-crypt` (`type = crypt`, `remote = drive-s3:${BUCKET_PREFIX}-drive`, `filename_encryption = standard`, `directory_name_encryption = true`, distinct `password` + `password2`).
  - `archive-s3` (`type = s3`, `provider = AWS`, `env_auth = true`, `profile = vixygrey-archive`, `region = us-west-2`, `storage_class = DEEP_ARCHIVE`, `server_side_encryption = AES256`) wrapped by `archive-crypt` (`type = crypt`, `remote = archive-s3:${BUCKET_PREFIX}-archive`, `filename_encryption = standard`, `directory_name_encryption = true`, independent `password` + `password2`).
  - `env_auth = true` with `profile` natively loads IAM Identity Center SSO profiles from `~/.aws/config` via AWS SDK for Go v2; `aws configure export-credentials` is documented as a fallback if needed.
- **Desktop scheduled document sync (`bisync`):**
  - User-level systemd timer (Linux) or `launchd` agent (macOS) runs every 10 minutes between `~/Documents` and `drive-crypt:docs` with `--check-access` (requires `RCLONE_TEST` sentinel on both sides), `--max-delete 10`, `--resilient`, `--recover`, and `--conflict-resolve none` (retains both conflicting files).
  - Initial setup runs `--resync --dry-run` then `--resync` once (`docs/runbooks/rclone-sync.md`).
  - Because there is no server-side heartbeat for client sync, the desktop timer's failure hook posts directly to `https://ntfy.${DOMAIN_NAME}/alerts` using a device-scoped ntfy token.
- **Desktop media (not synced):** Uploaded once to `drive-crypt:media` and accessed via `rclone mount drive-crypt:media ~/Media --vfs-cache-mode full` or `rclone copy`. Note egress impact against the 100 GB/month AWS free transfer allowance.
- **Desktop cold archives:** Uploaded via `rclone copy <archive.zip> archive-crypt:<project>/ --s3-storage-class DEEP_ARCHIVE`; restored via `rclone backend restore archive-crypt:<project>/<archive.zip> -o lifetime=7 -o priority=Standard` followed by `rclone copy` after thaw (`docs/runbooks/archive-restore.md`).
- **Phone (Termux):** On-demand `rclone ls` / `rclone copy` against `drive-crypt:` only (using IAM Identity Center device-code login, or the documented `vixygrey-server-phone-drive` fallback IAM user stored in the phone's secret manager entry). Zero background sync and zero archive access.
- **Key custody (`docs/runbooks/crypt-key-escrow.md`):** Both `drive-crypt` and `archive-crypt` password/salt pairs are stored in the Git-synced secret manager AND in offline physical/hardware escrow alongside the `rustic`/`restic` repository password. Never stored in AWS SSM Parameter Store or on the EC2 host.

---

## 5. Backup, Recovery, Scripts, and Governance Operations

### 5.1 Nightly Backup Pipeline (`host/sbin/backup-to-s3.sh`, `rustic` + `restic`, ADR-0018 C1)

Scheduled by tool-neutral `backup.timer` (`OnCalendar=*-*-* 03:15:00 UTC`, `Persistent=true`) and `backup.service`. Invoked inside `systemd-inhibit --what=shutdown --who=vixygrey-backup --why="Nightly S3 backup in progress"` so an `unattended-upgrades` reboot can never interrupt pruning.

Key reliability guarantees:
- Uses `set -Eeuo pipefail` so `ERR` traps propagate inside functions, with an `EXIT` trap that reports non-zero exits via `vixygrey-agent notify --priority high` and guarantees cleanup.
- Never auto-runs repository `init` (repository initialization is an explicit one-time deploy-runbook step).
- Uses Stalwart 1.x's built-in online RocksDB checkpoint backup (`stalwart-cli --url http://127.0.0.1:8080 create Task/StoreMaintenance --field maintenanceType=backup`) with zero mail downtime.
- Runs **`rustic`** (pinned ARM64 binary from `host/manifest/binaries.toml`) with rendered TOML profile `/etc/rustic/vixygrey-server.toml` (targeting `${BUCKET_PREFIX}-ec2-backups` via S3/OpenDAL using IMDSv2 instance-profile credentials, referencing `0600 /etc/vixygrey-server/secrets/restic.password`, enforcing `keep-daily = 7`, `keep-weekly = 4`, `keep-monthly = 6` with `--prune`).
- Keeps **`restic`** (from Ubuntu apt) as an independent second implementation over the identical repository format; runs `restic check --read-data-subset=5%` weekly (Sundays) so a bug in either tool is caught independently.
- Publishes `VixygreyServer/BackupSuccess = 1` via `vixygrey-agent metric put` and delivers success/failure notifications via `vixygrey-agent notify` to loopback `http://127.0.0.1:2586/alerts` (no AWS CLI or `curl` helper needed).

Rendered `/etc/rustic/vixygrey-server.toml` profile structure:
```toml
[repository]
repository = "opendal:s3"
password-file = "/etc/vixygrey-server/secrets/restic.password"

[repository.options]
bucket = "${BUCKET_PREFIX}-ec2-backups"
region = "${AWS_REGION}"
endpoint = "https://s3.${AWS_REGION}.amazonaws.com"

[backup]
tags = ["automated"]
globs = [
  "!/srv/forgejo/data/forgejo.db*",
  "!/srv/ntfy/*.db*",
  "!/srv/linkding/*.sqlite3*",
  "!/srv/freshrss/**/*.sqlite*",
  "!/srv/ente/postgres/*",
  "!/srv/stalwart/data/*",
  "!/etc/vixygrey-server/secrets/*",
]
[[backup.snapshots]]
sources = ["/srv", "/etc/wireguard", "/etc/containers/systemd", "/etc/vixygrey-server"]

[forget]
prune = true
keep-daily = 7
keep-weekly = 4
keep-monthly = 6
```
*(OpenDAL S3 IMDSv2 credential chain without static keys is empirically verified in `T2.5.4` and recorded in `ADR-0018` `## Outcome`; if OpenDAL requires any extra option, document it there before adding any static key.)*

### 5.2 Health and Maintenance Systemd Units (`host/systemd/`)

- **`backup.{service,timer}`:** Tool-neutral nightly backup unit (`03:15 UTC`, `Persistent=true`, `systemd-inhibit --what=shutdown`, `OnFailure=notify-ntfy@%n.service`).
- **`notify-ntfy@.service`:** Triggered by `OnFailure=notify-ntfy@%n.service`; runs `/usr/local/bin/vixygrey-agent notify --priority high --title "Unit Failed: %i" --message "..."`.
- **`disk-check.{service,timer}`:** Every 6 hours; alerts via `vixygrey-agent notify` and publishes `VixygreyServer/DiskUsagePercent` via `vixygrey-agent metric put` if `/` or `/srv` exceeds `75%`.
- **`cert-check.{service,timer}`:** Daily; probes TLS certs on `127.0.0.1:443` (per-hostname SNI) and `127.0.0.1:993` (`mail.${DOMAIN_NAME}`) with `openssl x509 -checkend 1209600`; alerts via `vixygrey-agent notify` if < 14 days remain.
- **`podman-prune.{service,timer}`:** Weekly (`Sun 05:00 UTC`); runs `podman image prune -af`.

### 5.3 Operator Scripts (`scripts/`)

1. **`scripts/gen-wireguard.sh`:** Generates server + peer WireGuard keypairs once into `.secrets/wireguard/` and writes all rendered private-key-bearing client profiles strictly into `.secrets/clients/` (never mixed into tracked `clients/`).
2. **`scripts/seed-secrets.sh`:**
   - Seeds `/vixygrey-server/*` `SecureString` parameters (`--no-overwrite` default; `--force` to rotate), including first-run app admin credentials and bcrypt hashes (`ntfy`).
   - Automates AWS SES SigV4 SMTP password derivation for `ses-smtp-relay` using the region-specific HMAC-SHA256 algorithm (`us-west-2`) and uploads `ses_smtp_user` + `ses_smtp_password` directly to SSM.
   - **Zero scrollback exposure for restic/rustic password:** Pipes the generated password directly to the operator's secret manager CLI (or writes it to `0600 .secrets/escrow-once.txt`), never printing it to stdout/scrollback.
3. **`scripts/deploy-host.sh`:** Runs `cdk deploy` and triggers `aws ssm send-command` on the instance to execute `/usr/local/bin/vixygrey-agent bundle fetch` and `/opt/vixygrey-server/host/bootstrap.sh` without replacing the instance.
4. **`scripts/verify.sh`:** Automates public DNS checks (`1.1.1.1`), split-horizon DNS checks (`10.8.0.1`) across all `serviceHostnames`, external `nmap` 8-port verification, `nftables` reload + container reachability check, off-VPN (`404`, including spoofed `X-Forwarded-For`) vs on-VPN (`200`/`302`) admin path checks, TLS validity, Chrony sync check, `! command -v aws` host check, and CloudWatch `VixygreyServer/BackupSuccess` check.
5. **`scripts/check-privacy.sh` & `.githooks/pre-commit`:** Blocks commits containing non-placeholder AWS account IDs (anything other than `123456789012`), non-placeholder hosted zone IDs, private key blocks, or unapproved real domains.

### 5.4 Staging Environment and IAM Identity Center Governance

- **Pre-Production Testing:** `cdk/config.staging.json` (gitignored) allows deploying `VixygreyServerStack` and `VixygreyServerReplicaStack` to a separate staging account or subdomain to validate CDK changes and `bootstrap.sh` before production rollout, then tearing down staging.
- **IAM Identity Center (`BedrockInvoke`, `DriveSync`, `ArchiveWrite`):** When `ssoInstanceArn` is provided in config, `SsoDeviceAccessConstruct` synthesizes `sso.CfnPermissionSet` resources for `BedrockInvoke` (`ADR-0004`), `DriveSync`, and `ArchiveWrite` (`ADR-0019`). When Identity Center lives in a separate management account, `clients/desktop/{bedrock,drive-sync,archive-write}-permission-set.json` provide the exact auditable inline policies for deployment there.
---

## Appendix A: Reverse Proxy Fallback Specification (Caddy / Ferron)

Per `ADR-0018` (C2), whichever reverse proxy is not currently active stays documented here as the tested fallback so switching back requires zero redesign:

- **Active Reverse Proxy: Caddy (`host/quadlets/caddy.container`, `host/config/caddy/Caddyfile.tmpl`):**
  - Retained as active after the `T2.5.5` Ferron `2.8.1` PoC gate failed Criterion 8 (no offline config validation CLI; see `ADR-0018` `## Outcome`).
  - Image: `docker.io/library/caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0` (`64m` cap, `NET_BIND_SERVICE`, TCP `:80`/`:443` only, `protocols h1 h2`, no access logs).
  - Reusable `(vpn_only)` snippet (`not remote_ip 10.8.0.0/24` -> `404`), `(security_headers)` snippet, and `header_up X-Forwarded-For {remote_host}` on `mail.${DOMAIN_NAME}`.
  - Validated in CI via `podman run --rm ... caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`.
- **Deferred Rust Candidate: Ferron (`docker.io/ferronserver/ferron:2.8.1`):**
  - Passed 9/10 `ADR-0018` criteria (`13.73 MB` RSS across 10 hostnames, TCP-peer `is_not_remote_ip` ignoring spoofed `X-Forwarded-For`, unbuffered streaming, SSE continuity, `301` DAV redirects, `protocols "h1" "h2"`, no access logs, distroless `linux/arm64` image), but failed Criterion 8 (no offline CLI config validator in `2.8.1`). Re-evaluate when upstream ships native config validation.
