# System Design Specification (SDS)

- **Project:** `vixygrey-server`
- **Status:** Baseline (Rev 3 + Design Review Remediation + ADR-0018 Rust Tooling + ADR-0019 `rclone crypt` + ADR-0020 NixOS Host)
- **Target Region:** `us-west-2` (primary), `us-east-2` (photo and drive replicas)
- **Precedence:** Normative for implementation (see [`AGENTS.md`](../AGENTS.md) §5)
- **Host Platform:** **NixOS** (`nixos-26.11` flake) with native systemd-sandboxed services + loopback-only `virtualisation.oci-containers` (Podman backend) where needed; **AWS CDK (TypeScript)** owns all AWS resources
- **References:** [`specs/requirements.md`](./requirements.md), [`specs/adr/README.md`](./adr/README.md), [`OVERVIEW.md`](../OVERVIEW.md)

---

## 1. System Topology and Trust Boundaries

### 1.1 Network and Trust Zones

| Zone | Network / Interface | Permitted Traffic | Enforcement Layers |
|---|---|---|---|
| **Public Edge** | Internet -> Elastic IP (uplink ENI, e.g. `ens5`) | TCP `22` (Git SSH, rate-limited), `25`, `80`, `443` (TCP only), `465`, `587`, `993`; UDP `51820` (WireGuard) | 1. AWS Security Group (8 rules, IPv4 only)<br>2. Native NixOS `networking.nftables` `input` allowlist (zero public container DNAT)<br>3. Reverse proxy public-path allowlists<br>4. Socket bind isolation (Git SSH on `<private-ip>:22`, host `sshd` on `10.8.0.1:22`) |
| **VPN Plane** | WireGuard `wg0` (`10.8.0.0/24`, server `10.8.0.1`) | Host `sshd` (`10.8.0.1:22`), Blocky DNS (`10.8.0.1:53`), Reverse proxy admin routes (`remote_ip 10.8.0.0/24`) | 1. Encrypted WireGuard tunnel<br>2. Native `nftables` (`iifname "wg0" ip saddr 10.8.0.0/24 accept`)<br>3. Uplink-only masquerade (`oifname "${uplinkInterface}"`, preserving `10.8.0.x` to local services)<br>4. Socket bind address (`10.8.0.1`)<br>5. Blocky split-horizon DNS -> `10.8.0.1`<br>6. Reverse proxy `@vpn remote_ip 10.8.0.0/24` |
| **Host Loopback (`127.0.0.1`)** | Native systemd services & any loopback-only `oci-containers` | Reverse proxy -> upstream services (`127.0.0.1:*` / Unix sockets); PostgreSQL local socket; internal SMTP `:587` to Stalwart; host alerts -> `127.0.0.1:2586` (ntfy) | Systemd sandboxing (`ProtectSystem=strict`, `NoNewPrivileges`, exposure `<= 4.0`, `NFR-SEC-007`); `/run/secrets` tmpfs (`0400`, `NFR-SEC-008`); zero public container ports |
| **AWS Control Plane & Direct Client S3** | IAM + VPC S3 Gateway Endpoint + IMDSv2 (host); direct HTTPS + `rclone crypt` (devices) | Host: S3 R/W on server buckets (`ente-photos`, `mail-blobs`, `ec2-backups`), read on `${bucketPrefix}-nix-cache`, SSM reads, Route 53 `_acme-challenge` TXT, CloudWatch metrics. Devices: Bedrock + encrypted S3 (`-drive`, `-archive`) via IAM Identity Center | `EC2-VixygreyServer-Role` has explicit `Deny` on S3 version deletion and **zero** access to `-drive`, `-drive-replica`, `-archive`, or `-ente-photos-replica`; IMDSv2 hop limit `2`; GitHub OIDC deploy role scoped strictly to `main` |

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
  readonly amiId: string;              // private flake-built NixOS ARM64 AMI ID (placeholder "ami-0123456789abcdef0")
  readonly githubRepo: string;         // e.g. "vixygrey/vixygrey-server-setup" for branch-locked OIDC trust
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
### 2.6 `NixCacheConstruct` (`cdk/lib/constructs/nix-cache.ts`, ADR-0020)

Replaces the legacy `ConfigBundleConstruct` S3 asset bundle:
- Provisions private, SSE-S3 encrypted S3 bucket `${bucketPrefix}-nix-cache` (`BlockPublicAccess.BLOCK_ALL`, `enforceSSL: true`).
- Configures lifecycle expiration for objects older than `90 days` (paired with an optional periodic binary-cache GC job) so store closures do not grow unbounded.
- Grants **read-only** access (`s3:GetObject`, `s3:ListBucket`) to `EC2-VixygreyServer-Role` and **read/write** access to the GitHub OIDC CI deploy role (§2.12).

### 2.7 `ComputeConstruct` (`cdk/lib/constructs/compute.ts`)

#### IAM Instance Role (`EC2-VixygreyServer-Role`)

1. **Managed Policy:** `AmazonSSMManagedInstanceCore`.
2. **Server-Accessed Primary S3 Buckets Read/Write (3 buckets only):**
   - `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload` on `${bucketPrefix}-{ente-photos,mail-blobs,ec2-backups}/*` only.
   - `s3:ListBucket`, `s3:ListBucketMultipartUploads`, `s3:GetBucketLocation` on those three bucket ARNs only.
   - **Zero access** to `${bucketPrefix}-drive`, `${bucketPrefix}-drive-replica`, `${bucketPrefix}-archive`, or `${bucketPrefix}-ente-photos-replica` (`ADR-0019`).
3. **Nix Binary Cache Read-Only (`ADR-0020`):**
   - `s3:GetObject`, `s3:ListBucket` on `${bucketPrefix}-nix-cache` so `Selfhost-Switch` can realize CI-signed store paths.
4. **Explicit S3 Version-Purge and Tamper Deny:**
   - `Effect: Deny` for `s3:DeleteObjectVersion`, `s3:PutBucketVersioning`, `s3:PutLifecycleConfiguration`, `s3:PutBucketPolicy`, `s3:DeleteBucket` on `${bucketPrefix}-{ente-photos,mail-blobs,ec2-backups}` and `/*`.
5. **SSM Parameter Store Secrets (dual-ARN grant):**
   - `ssm:GetParameter`, `ssm:GetParameters`, `ssm:GetParametersByPath` on **both**:
     - `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server`
     - `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/*`
   - `kms:Decrypt` on `*` conditioned on `kms:ViaService = ssm.${region}.amazonaws.com`.
6. **Route 53 ACME DNS-01 (ADR-0002):**
   - `route53:ChangeResourceRecordSets` on `arn:aws:route53:::hostedzone/${hostedZoneId}` with:
     - `ForAllValues:StringLike`: `{ 'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['_acme-challenge.*'] }`
     - `ForAllValues:StringEquals`: `{ 'route53:ChangeResourceRecordSetsRecordTypes': ['TXT'] }`
   - `route53:GetChange`, `route53:ListResourceRecordSets` on the hosted zone, plus `route53:ListHostedZonesByName` on `*`.
7. **CloudWatch Custom Metrics:**
   - `cloudwatch:PutMetricData` on `*` conditioned on `cloudwatch:namespace = VixygreyServer`.
8. **Zero Bedrock permissions:** `EC2-VixygreyServer-Role` has no `bedrock:*` grants (ADR-0004).

#### Launch Template, Instance, Custom NixOS AMI, and `/srv` Volume

- **Launch Template:** `t4g.medium`, private flake-built NixOS ARM64 AMI (`ec2.MachineImage.genericLinux({ [config.awsRegion]: config.amiId })`), `requireImdsv2: true`, `httpPutResponseHopLimit: 2`, `creditSpecification: UNLIMITED`, encrypted **30 GB** `gp3` root volume (`deleteOnTermination: true`) for `/nix` and generations.
- **UserData:** Empty or constant (never evaluated as Nix config because `virtualisation.amazon-init.enable = false` is baked into the custom AMI). Day-to-day updates flow exclusively through `Selfhost-Switch` (§2.12, §3.1) with zero instance replacement.
- **Instance Tags:** `Name: vixygrey-server`, `Project: vixygrey-server`, `selfhost: server` (target tag for `Selfhost-Switch` SSM Run Command).
- **Standalone `/srv` Data Volume (`ec2.Volume` + `ec2.CfnVolumeAttachment`):** 40 GB `gp3`, encrypted, `RemovalPolicy.RETAIN`, tagged `Name: vixygrey-server-srv` and `DlmSnapshot: daily`, attached at `/dev/sdf`. NixOS formats it once with filesystem label `srv` (guarded oneshot if `blkid` finds no filesystem) and mounts it via `fileSystems."/srv" = { device = "/dev/disk/by-label/srv"; fsType = "ext4"; options = [ "defaults" "noatime" "nofail" ]; };`.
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

### 2.12 `DeployConstruct` (`cdk/lib/constructs/deploy.ts`, ADR-0020)

- **GitHub OIDC Provider & Deploy Role:**
  - Creates (or imports) the `token.actions.githubusercontent.com` OIDC provider and an IAM Role trusted strictly by `sub = repo:${config.githubRepo}:ref:refs/heads/main`.
  - Scoped strictly to:
    1. Read/write on `${bucketPrefix}-nix-cache` (pushing CI-signed closures).
    2. `ssm:PutParameter` on `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/deploy/*`.
    3. `ssm:SendCommand` restricted strictly to document `Selfhost-Switch` and EC2 instances matching tag `selfhost=server`, plus `ssm:GetCommandInvocation` / `ssm:ListCommandInvocations`.
- **`Selfhost-Switch` SSM Document (`ssm.CfnDocument`):**
  - Reads `/vixygrey-server/deploy/system-path` from SSM.
  - Runs `nix-store --realise "${SYSTEM_PATH}"` against `s3://${BUCKET_PREFIX}-nix-cache?region=${AWS_REGION}` (Nix verifies store signatures against `trusted-public-keys`).
  - Activates cleanly: `nix-env -p /nix/var/nix/profiles/system --set "${SYSTEM_PATH}"` and `"${SYSTEM_PATH}/bin/switch-to-configuration" switch`.
  - Checks whether `/run/booted-system/kernel` differs from `/run/current-system/kernel`; if so, schedules a post-backup reboot for `05:30 UTC` via systemd timer/transient unit respecting backup shutdown inhibitors.
  - Reports switch success or failure to loopback ntfy (`http://127.0.0.1:2586/alerts`).
- **Manual AMI Build Role:**
  - Separate GitHub OIDC role (manual `workflow_dispatch` only) plus AWS `vmimport` service role granting strictly the S3 staging bucket, `ec2:ImportSnapshot`, `ec2:DescribeImportSnapshotTasks`, and `ec2:RegisterImage` permissions needed to publish private NixOS ARM64 AMIs.

---

## 3. NixOS Flake Host, Pull Deploys, Secrets, and Firewall (`flake.nix`, `nix/`)

### 3.1 Flake Layout, Custom AMI, and Pull-Based Deploy Pipeline (`ADR-0020`)

```text
flake.nix / flake.lock          # pinned to NixOS stable branch nixos-26.11
nix/
  hosts/server/
    default.nix                 # imports, hostname, nix.gc, auto-optimise-store, boot limit=10
    hardware-ec2.nix            # amazon-image module, virtualisation.amazon-init.enable = false, /srv mount, 2G swap
    users.nix                   # pinned static UIDs/GIDs for every service user (preserves /srv ownership)
    firewall.nix                # declarative networking.nftables (§3.2)
    wireguard.nix               # networking.wireguard wg0 (10.8.0.1/24, keys from /run/secrets)
    secrets.nix                 # selfhost-secrets.service (SSM -> tmpfs /run/secrets, 0400) (§3.3)
    backup.nix                  # rustic nightly backup + weekly restic verifier (§5.1)
    services/<service>.nix      # one hardened module per service (§4)
  pkgs/                         # explicit documented overrides (e.g. Stalwart 1.x, rustic 0.12.x, optional Rust secret-fetcher)
  lib/                          # shared helpers (serviceHostnames list, systemd hardening preset)
.github/workflows/nix.yml       # PR check (fmt/statix/deadnix/flake check) + main build/sign/push/Selfhost-Switch
.github/workflows/ami.yml       # manual-dispatch ARM64 amazon-image build + VM Import + RegisterImage
.github/workflows/flake-update.yml # weekly scheduled flake.lock update PR
```

- **Core NixOS Host Settings:**
  - `virtualisation.amazon-init.enable = false` (verified exact option name in `nixos-26.11`).
  - `system.autoUpgrade.enable = false` (all changes flow through reviewed PRs and CI).
  - `boot.loader.grub.configurationLimit = 10` (or active bootloader equivalent) for instant rollback.
  - `nix.gc = { automatic = true; dates = "weekly"; options = "--delete-older-than 30d"; };` and `nix.settings.auto-optimise-store = true;`.
  - `nix.settings.substituters` includes `s3://${bucketPrefix}-nix-cache?region=us-west-2`; `nix.settings.trusted-public-keys` pins the CI signing public key.
  - `services.chrony` configured with `169.254.169.123 prefer iburst minpoll 4 maxpoll 4`.
  - `services.journald.extraConfig` enforces `SystemMaxUse=256M` and `MaxRetentionSec=14day`.
- **Rollback (`docs/runbooks/rollback.md`):**
  - Documented SSM Run Command executes `nix-env -p /nix/var/nix/profiles/system --rollback && /nix/var/nix/profiles/system/bin/switch-to-configuration switch` without rebuilding or touching S3.

### 3.2 Declarative Host Firewall (`nix/hosts/server/firewall.nix`)

NixOS `networking.nftables.enable = true` owns the complete ruleset (no container netavark DNAT or `flush ruleset` conflicts; any remaining OCI containers publish strictly on `127.0.0.1`):

```nft
table inet vixygrey_server {
    chain input {
        type filter hook input priority 0; policy drop;

        ct state established,related accept
        ct state invalid drop
        iifname "lo" accept

        # WireGuard VPN peers (10.8.0.0/24): host sshd, Blocky DNS, reverse proxy VPN listener
        iifname "wg0" ip saddr 10.8.0.0/24 accept

        # Public inbound ports (native services; rate-limited Git SSH on TCP 22)
        iifname "${uplinkInterface}" tcp dport 22 ct state new limit rate 15/minute burst 30 packets accept
        iifname "${uplinkInterface}" tcp dport { 25, 80, 443, 465, 587, 993 } accept
        iifname "${uplinkInterface}" udp dport 51820 accept

        # Essential ICMP
        ip protocol icmp icmp type { echo-request, destination-unreachable, time-exceeded } limit rate 10/second accept
    }

    chain forward {
        type filter hook forward priority 0; policy drop;

        ct state established,related accept
        ct state invalid drop

        # VPN egress only (no public container DNAT)
        iifname "wg0" oifname "${uplinkInterface}" ip saddr 10.8.0.0/24 accept
    }

    chain postrouting {
        type nat hook postrouting priority srcnat; policy accept;

        # Masquerade VPN client traffic strictly on the uplink interface (e.g. ens5)
        ip saddr 10.8.0.0/24 oifname "${uplinkInterface}" masquerade
    }
}
```

- **Git SSH (`:22`) vs Host `sshd` (`10.8.0.1:22`):** Host `services.openssh` sets `listenAddresses = [ { addr = "10.8.0.1"; port = 22; } ]` ordered after `wg0`. The Git service binds the instance private IP on port `22` (Forgejo `settings.server.SSH_LISTEN_HOST` or Soft-Serve `ssh.listen_addr`, granted `CAP_NET_BIND_SERVICE` only), or uses NixOS `sshd` with `AuthorizedKeysCommand` if the selected Git service cannot bind a specific address.

### 3.3 Runtime Secrets Delivery (`nix/hosts/server/secrets.nix`, NFR-SEC-008)

- **Zero secrets in Git or `/nix/store`:** No `sops-nix`, no `agenix`, and no secret values passed into Nix module options that serialize to `/nix/store`.
- **`selfhost-secrets.service`** (`Type=oneshot`, `RemainAfterExit=yes`, `Before=` all secret-consuming services):
  - Writes strictly into `/run/secrets` on **tmpfs** (`mode 0750` directory).
  - Executes paginated recursive decrypted `GetParametersByPath /vixygrey-server` via the EC2 instance profile (initial implementation uses a compact script calling `pkgs.awscli2`; optional replacement with a minimal Rust secret-fetcher packaged in `nix/pkgs/` remains available from `ADR-0018` C3).
  - Writes each secret to `/run/secrets/<name>` with mode `0400` and `chown` to the consuming service's pinned user from `users.nix`.
- Services consume secrets strictly via native `*File` module options (e.g., `passwordFile`, `privateKeyFile`), systemd `LoadCredential=`, or `EnvironmentFile=/run/secrets/<service>.env`.

### 3.4 WireGuard Configuration (`nix/hosts/server/wireguard.nix`)

- Managed declaratively via `networking.wireguard.interfaces.wg0` (or `systemd.network`):
  - `ips = [ "10.8.0.1/24" ]`, `listenPort = 51820`, `privateKeyFile = "/run/secrets/wg-server-private-key"`.
  - Peers `10.8.0.2/32` (phone), `10.8.0.3/32` (desktop), `10.8.0.4/32` (spare) loaded cleanly with public keys from SSM without regenerating keys across switches or rebuilds.

### 3.5 Supply-Chain Integrity (`flake.lock` & `nix/pkgs/`, NFR-SEC-005)

- Replaces `host/manifest/binaries.toml`: every host binary (`rustic`, `restic`, `stalwart`, `caddy`, optional `ferron` or `youki`) is pinned cryptographically by `flake.lock` and Nix fixed-output hashes (`nix/pkgs/` overlays for any package newer than `nixos-26.11`).
- CI signs every built closure before uploading to `${bucketPrefix}-nix-cache`; the host rejects unsigned or tampered closures via `trusted-public-keys`.

---

## 4. NixOS Services, Systemd Sandboxing, and Loopback OCI Policy

### 4.1 Native Module Matrix and Systemd Hardening Contract (`NFR-SEC-003`, `NFR-SEC-007`)

- **Hardening preset (`nix/lib/hardening.nix`):** Every native service applies `ProtectSystem = "strict"`, `PrivateTmp = true`, `NoNewPrivileges = true`, `ProtectHome = true`, `ProtectKernelTunables = true`, `ProtectControlGroups = true`, minimal `CapabilityBoundingSet`, `ReadWritePaths = [ "/srv/<service>" ]`, `MemoryMax = "<cap>"`, `OnFailure = [ "notify-ntfy@%n.service" ]` (except `ntfy-sh`), and `DynamicUser = true` where persistent ownership permits. Target `systemd-analyze security <unit>` exposure score `<= 4.0` (with explicit documented exceptions).
- **Loopback-only OCI containers (only where no native module is used):** Managed via `virtualisation.oci-containers` (`backend = "podman"`), pinned by exact version + `@sha256:` digest (`ADR-0017`), bound strictly to `127.0.0.1` (or Unix socket), behind the native reverse proxy.
- **Verified `nixos-26.11` service map** *(items marked "pending owner decision" will be finalized by upcoming service briefs)*:

| Service | NixOS Module / Runtime | `nixos-26.11` Status | Bind / Listener | State Dir (`/srv`) | Notes |
|---|---|---|---|---|---|
| **WireGuard** | `networking.wireguard` | Native | `0.0.0.0:51820/udp`, `10.8.0.1/24` | — | Private key from `/run/secrets` |
| **Firewall** | `networking.nftables` | Native | Host kernel | — | Full declarative ruleset (§3.2) |
| **Host SSH** | `services.openssh` | Native | `10.8.0.1:22/tcp` | — | Key-only; starts after `wg0` |
| **Blocky DNS** | `services.blocky` | Native (`0.38.0`) | `10.8.0.1:53` (TCP/UDP) | — | Split-horizon from canonical `serviceHostnames` |
| **Reverse Proxy** | `services.caddy` *(active)* | Native (`2.11.9`) | `:80/tcp`, `:443/tcp` | `/srv/caddy` | Access logs off; `pkgs.ferron` (`2.8.1`) deferred per `ADR-0018` C2 |
| **Stalwart** | `services.stalwart` | Native *(overlay to 1.x in `nix/pkgs/` if lagging)* | `:25,:465,:587,:993` TCP; `127.0.0.1:8080` | `/srv/stalwart` + S3 `mail-blobs` | ACME DNS-01 (`ADR-0002`); S3 blobs (`ADR-0009`); SES `:587` |
| **Git Hosting** | `services.forgejo` *(pending: `services.soft-serve`)* | Native (`17.0.2` / `0.12.4`) | `<private-ip>:22/tcp`; `127.0.0.1:3000` | `/srv/forgejo` | Scoped deploy keys + non-exempt branch protection |
| **ntfy** | `services.ntfy-sh` | Native (`2.38.3`) | `127.0.0.1:2586/tcp` | `/srv/ntfy` | Declarative users/ACLs/tokens from `/run/secrets` |
| **PostgreSQL** | `services.postgresql` | Native (`postgresql_16` pinned) | Local Unix socket / `127.0.0.1:5432` | `/srv/postgresql` | For Ente (and Miniflux if chosen) |
| **Ente** | `services.ente` *(or loopback `oci-containers`; `web` pending)* | Native (`museum` + `ente-web`) | `127.0.0.1:8080` (`:3000/:3002` if web kept) | S3 `ente-photos` + Postgres | Tests IMDSv2 first (`ADR-0003`) |
| **RSS** | `services.freshrss` *(pending: `services.miniflux` `2.3.6`)* | Native | `127.0.0.1:*` | `/srv/freshrss` (or Postgres) | Google Reader API / Fever |
| **Bookmarks** | `services.linkding` *(pending: keep or drop)* | Native (`1.47.0`) | `127.0.0.1:9090` | `/srv/linkding` | `/admin*` VPN-gated if kept |
| **Backups** | `nix/hosts/server/backup.nix` | Native systemd + `rustic` / `restic` | — | `/srv/_dumps` -> S3 `ec2-backups` | `rustic` nightly + `restic` weekly check (`ADR-0018` C1) |
| **Time & Logs** | `services.chrony` + `journald` | Native | — | — | Amazon Time Sync `169.254.169.123`; `14d` / `256M` cap |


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

### 5.1 Nightly Backup Pipeline (`nix/hosts/server/backup.nix`, `rustic` + `restic`, ADR-0018 C1, ADR-0020)

Declared directly as NixOS `systemd.services.backup` and `systemd.timers.backup` (`OnCalendar = "*-*-* 03:15:00 UTC"`, `Persistent = true`). Invoked inside `systemd-inhibit --what=shutdown --who=vixygrey-backup --why="Nightly S3 backup in progress"` so a scheduled `05:30 UTC` kernel-diff reboot can never interrupt pruning.

Key reliability guarantees:
- Uses `set -Eeuo pipefail` with an `EXIT` trap that delivers failure alerts to loopback ntfy (`http://127.0.0.1:2586/alerts`) and guarantees cleanup.
- Never auto-runs repository `init` (one-time runbook step).
- Dumps live SQLite databases (`sqlite3 .backup`), PostgreSQL (`pg_dumpall | zstd`), and Stalwart 1.x online RocksDB checkpoint backup into `/srv/_dumps` with zero mail downtime.
- Runs Nix-packaged **`rustic`** with `/etc/rustic/vixygrey-server.toml` (referencing tmpfs `/run/secrets/restic-password`, mode `0400`) backing up `/srv` (excluding live DB files) to `${bucketPrefix}-ec2-backups` via OpenDAL S3 IMDSv2 (empirically verified in `ADR-0018` `## Outcome`). Host OS/service configs come from the Git flake and do not need backing up.
- Retains Nix-packaged **`restic`** as an independent second implementation running weekly `restic check --read-data-subset=5%` (Sundays).
- Publishes `VixygreyServer/BackupSuccess = 1` to CloudWatch and delivers low-priority success / high-priority failure alerts to loopback ntfy.

### 5.2 Health and Maintenance Systemd Units (`nix/hosts/server/`)

- **`backup.{service,timer}`:** Nightly `rustic` backup + weekly `restic check` (`03:15 UTC`, `Persistent=true`, `systemd-inhibit`, `OnFailure=notify-ntfy@%n.service`).
- **`notify-ntfy@.service`:** Triggered by `OnFailure=notify-ntfy@%n.service`; posts high-priority alert to `http://127.0.0.1:2586/alerts` using `/run/secrets/ntfy-server-token`.
- **`disk-check.{service,timer}`:** Every 6 hours; alerts ntfy and publishes `VixygreyServer/DiskUsagePercent` if `/` or `/srv` exceeds `75%`.
- **`cert-check.{service,timer}`:** Daily; probes TLS certs on `127.0.0.1:443` (per-hostname SNI) and `127.0.0.1:993` (`mail.${DOMAIN_NAME}`) with `openssl x509 -checkend 1209600`; alerts ntfy if < 14 days remain.
- **`nix-gc.timer`:** Weekly (`nix.gc`, `--delete-older-than 30d`) + store optimisation to keep the 30 GB root volume clean.
- **Kernel-diff reboot:** Triggered by `Selfhost-Switch` only when `/run/booted-system/kernel` != `/run/current-system/kernel`, scheduled for `05:30 UTC` post-backup window.

### 5.3 Operator Scripts (`scripts/`)

1. **`scripts/gen-wireguard.sh`:** Generates server + peer WireGuard keypairs once into `.secrets/wireguard/` and writes all rendered private-key-bearing client profiles strictly into `.secrets/clients/`.
2. **`scripts/seed-secrets.sh`:**
   - Seeds `/vixygrey-server/*` `SecureString` parameters (`--no-overwrite` default; `--force` to rotate), including first-run app admin credentials and bcrypt hashes (`ntfy`).
   - Automates AWS SES SigV4 SMTP password derivation for `ses-smtp-relay` and uploads `ses_smtp_user` + `ses_smtp_password` directly to SSM.
   - Never prints the `rustic`/`restic` repository password to stdout/scrollback (pipes to secret manager CLI or `0600 .secrets/escrow-once.txt`).
3. **`scripts/verify.sh`:** Automates public DNS (`1.1.1.1`) & split-horizon DNS (`10.8.0.1`) checks across all 9 `serviceHostnames`, external `nmap` 8-port verification, off-VPN (`404`, incl. spoofed `X-Forwarded-For`) vs on-VPN (`200`/`302`) admin path checks, `systemd-analyze security` threshold check (`<= 4.0`), TLS validity, Chrony sync, `rustic`/`restic` cross-check, and CloudWatch `VixygreyServer/BackupSuccess` check.
4. **`scripts/check-privacy.sh` & `.githooks/pre-commit`:** Blocks commits containing non-placeholder AWS account IDs (anything other than `123456789012`), non-placeholder hosted zone IDs, real AMI IDs, private key blocks, or unapproved real domains.

### 5.4 Staging Environment and IAM Identity Center Governance

- **Pre-Production Testing:** `cdk/config.staging.json` (gitignored) allows deploying `VixygreyServerStack` and `VixygreyServerReplicaStack` to a separate staging account or subdomain to test CDK changes, custom AMIs, and `Selfhost-Switch` before production rollout, then tearing down staging.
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
