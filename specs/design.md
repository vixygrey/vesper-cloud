# System Design Specification (SDS)

- **Project:** `vixygrey-server`
- **Status:** Baseline (Rev 3 + Design Review Remediation + ADR-0018 Rust Tooling + ADR-0019 `rclone crypt` + ADR-0020 NixOS Host + ADR-0021 Services, VPN-Only Surface & Dracula-Sakura Theme)
- **Target Region:** `us-west-2` (primary), `us-east-2` (photo and drive replicas)
- **Precedence:** Normative for implementation (see [`AGENTS.md`](../AGENTS.md) §5)
- **Host Platform:** **NixOS** (`nixos-26.11` flake, hostname **`yozakura`**) with 100% native systemd-sandboxed services (zero OCI containers required); **AWS CDK (TypeScript)** owns all AWS resources
- **References:** [`specs/requirements.md`](./requirements.md), [`specs/adr/README.md`](./adr/README.md), [`OVERVIEW.md`](../OVERVIEW.md)

---

## 1. System Topology and Trust Boundaries

### 1.1 Network and Trust Zones

| Zone | Network / Interface | Permitted Traffic | Enforcement Layers |
|---|---|---|---|
| **Public Edge** | Internet -> Elastic IP (uplink ENI, e.g. `ens5`) | TCP `25`, `443` (TCP only; `mail.` public JMAP/DAV & `ntfy.` only), `465`, `587`, `993`; UDP `51820` (WireGuard). **No public TCP `22` or `80`.** | 1. AWS Security Group (6 rules, IPv4 only)<br>2. Native NixOS `networking.nftables` `input` allowlist<br>3. Reverse proxy public-path allowlists & wildcard DNS-01 TLS<br>4. Route 53 public health checks (`mail.` HTTPS/TCP25, `ntfy.` HTTPS) |
| **VPN Plane** | WireGuard `wg0` (`10.8.0.0/24`, server `10.8.0.1`) | Host `sshd` (`10.8.0.1:2222`), `soft-serve` SSH (`10.8.0.1:22`), Blocky DNS (`10.8.0.1:53`), Reverse proxy VPN-only hosts (`git.`, `rss.`, `photos-api.`, `atuin.`) & admin paths (`remote_ip 10.8.0.0/24`) | 1. Encrypted WireGuard tunnel<br>2. Native `nftables` (`iifname "wg0" ip saddr 10.8.0.0/24 accept`)<br>3. Uplink-only masquerade (`oifname "${uplinkInterface}"`, preserving `10.8.0.x` to local services)<br>4. Socket bind address (`10.8.0.1`)<br>5. Blocky split-horizon DNS -> `10.8.0.1` (VPN-only names absent from Route 53)<br>6. Reverse proxy `@vpn remote_ip 10.8.0.0/24` |
| **Host Loopback (`127.0.0.1`)** | 9 native NixOS systemd services | Reverse proxy -> upstreams (`127.0.0.1:*`); shared PostgreSQL (`/run/postgresql` for Ente, Miniflux, Atuin); internal SMTP `:587` to Stalwart (`ente@`); host alerts & digest -> `127.0.0.1:2586` (ntfy) | Systemd sandboxing (`ProtectSystem=strict`, `NoNewPrivileges`, exposure `<= 4.0`, `NFR-SEC-007`); `/run/secrets` tmpfs (`0400`, `NFR-SEC-008`); zero public container ports |
| **AWS Control Plane & Direct Client S3** | IAM + VPC S3 Gateway Endpoint + IMDSv2 (host); direct HTTPS + `rclone crypt` (devices) | Host: S3 R/W on server buckets (`ente-photos`, `mail-blobs`, `ec2-backups`), read on `${bucketPrefix}-nix-cache`, SSM `/secrets` reads, Route 53 `_acme-challenge` TXT, CloudWatch metrics & read-only Cost Explorer/CloudWatch for weekly digest. Devices: Bedrock + encrypted S3 (`-drive`, `-archive`) via IAM Identity Center | `EC2-VixygreyServer-Role` has explicit `Deny` on S3 version deletion and **zero** access to `-drive`, `-drive-replica`, `-archive`, or `-ente-photos-replica`; IMDSv2 hop limit `1` (zero containers); GitHub OIDC deploy role scoped strictly to `main` |

```mermaid
flowchart TB
    subgraph Internet["Public Internet"]
        PubUser["Public / UnifiedPush / Mail Client"]
        ExtMTA["External MTA"]
    end

    subgraph VPN["WireGuard Tunnel (10.8.0.0/24)"]
        VpnPeer["Desktop (10.8.0.3) / Phone (10.8.0.2)"]
    end

    subgraph Host["yozakura - EC2 t4g.medium (NixOS nixos-26.11, wg0: 10.8.0.1)"]
        Blocky["Blocky DNS (10.8.0.1:53)"]
        Sshd["Host sshd (10.8.0.1:2222)"]
        SoftServeSsh["soft-serve SSH (10.8.0.1:22)"]
        Caddy["Caddy (:443/tcp only, *.example.com DNS-01)"]
        StalwartMail["Stalwart 1.x (:25, :465, :587, :993)"]

        subgraph Loopback["Host Loopback (127.0.0.1 / /run/postgresql)"]
            SoftServeHttp["soft-serve HTTP (127.0.0.1:23232)"]
            StalwartHttp["Stalwart HTTP/DAV/JMAP (127.0.0.1:8080)"]
            EnteMuseum["Ente museum API (127.0.0.1:8082)"]
            Miniflux["Miniflux RSS (127.0.0.1:8081)"]
            Atuin["Atuin sync (127.0.0.1:8888)"]
            Ntfy["ntfy (127.0.0.1:2586)"]
            Postgres["PostgreSQL 16 (/run/postgresql)"]
        end
    end

    VpnPeer -->|"DNS query"| Blocky
    Blocky -.->|"Resolves public + VPN hostnames -> 10.8.0.1"| VpnPeer
    VpnPeer -->|"Admin SSH 10.8.0.1:2222"| Sshd
    VpnPeer -->|"Git SSH 10.8.0.1:22"| SoftServeSsh
    VpnPeer -->|"HTTPS 10.8.0.1:443 (src 10.8.0.x preserved)"| Caddy
    PubUser -->|"HTTPS EIP:443 (mail. public + ntfy. only)"| Caddy
    ExtMTA -->|"SMTP :25"| StalwartMail

    Caddy -->|"VPN only: git."| SoftServeHttp
    Caddy -->|"Public DAV/JMAP + VPN admin"| StalwartHttp
    Caddy -->|"VPN only: photos-api."| EnteMuseum
    Caddy -->|"VPN only: rss."| Miniflux
    Caddy -->|"VPN only: atuin."| Atuin
    Caddy -->|"Public: ntfy."| Ntfy
    EnteMuseum --> Postgres
    Miniflux --> Postgres
    Atuin --> Postgres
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
  readonly serviceHostnames: Array<{
    readonly name: string;             // e.g. "mail", "ntfy", "git", "rss", "photos-api", "atuin"
    readonly exposure: 'public' | 'vpn'; // "public" -> Route 53 A record + Blocky; "vpn" -> Blocky only
  }>;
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
- `serviceHostnames` is non-empty and deduplicated; `DnsMailConstruct` publishes Route 53 A records **only** for `exposure === 'public'` (`mail`, `ntfy`, plus optional HTTPS `autoconfig`), while Blocky (`nix/lib/hostnames.nix`) maps **all** `public` and `vpn` entries to `10.8.0.1` so public and split-horizon DNS never drift.

### 2.2 Multi-Stack Entrypoint (`cdk/bin/app.ts`)

1. `VixygreyServerReplicaStack` in `env: { account: config.accountId, region: config.replicaRegion }` (`us-east-2`):
   - Provisions `${config.bucketPrefix}-ente-photos-replica` and `${config.bucketPrefix}-drive-replica` (`ADR-0012`, `ADR-0019`).
2. `VixygreyServerStack` in `env: { account: config.accountId, region: config.awsRegion }` (`us-west-2`):
   - `mainStack.addDependency(replicaStack)` ensures both replica buckets exist before primary replication rules are attached.
   - Composes the constructs described in §2.3 through §2.12.
3. `VixygreyServerHealthStack` (`cdk/lib/health-stack.ts`) in `env: { account: config.accountId, region: 'us-east-1' }`:
   - Provisions the 3 Route 53 public endpoint health checks, their `us-east-1` CloudWatch `HealthCheckStatus` alarms (Route 53 publishes health-check metrics strictly in `us-east-1`), and a `us-east-1` SNS alert topic subscribed to `config.alertEmail` (`ADR-0021`).
### 2.3 `NetworkingConstruct` (`cdk/lib/constructs/networking.ts`)

- **VPC (`ec2.Vpc`):**
  - `ipAddresses: ec2.IpAddresses.cidr('10.42.0.0/24')`, `maxAzs: 1`, `natGateways: 0`, one public subnet, IPv4 only.
- **S3 Gateway Endpoint:**
  - `vpc.addGatewayEndpoint('S3GatewayEndpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 })`.
- **Security Group (`ec2.SecurityGroup`):**
  - `allowAllOutbound: true`, IPv4 only (zero IPv6 rules).
  - Exactly 6 inbound rules from `ec2.Peer.anyIpv4()` (public TCP `22` and TCP `80` removed per `ADR-0021`):
    - TCP `25` (`Stalwart Inbound SMTP`)
    - TCP `443` (`Reverse Proxy HTTPS, TCP only: mail. public paths & ntfy.`)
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
| `entePhotosBucket` | `${bucketPrefix}-ente-photos` | EC2 role (or `ente-s3` fallback) | Noncurrent expire `30d`; web CORS (`photos.`, `albums.`) removed (`ADR-0021`); conditional single narrow CORS rule only if Phase 4 verifies Ente Electron desktop direct upload requires it; S3 CRR to `us-east-2` |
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

#### SSM Parameter Store Schema (`/vixygrey-server/secrets/*` vs `/vixygrey-server/deploy/*`)

Deploy parameters (`String`, CI-writable by the branch-locked GitHub OIDC role) are isolated under `/vixygrey-server/deploy/*`:
- `/vixygrey-server/deploy/system-path`: Updated on every `main` Nix CI build (`nix.yml`) with the signed NixOS store path realized by `Selfhost-Switch`.

All runtime secrets live outside CDK and Git as `SecureString` parameters under `/vixygrey-server/secrets/*`, created by `scripts/seed-secrets.sh` and materialized onto tmpfs `/run/secrets/` (`0400`) by `yozakura secrets`:

| SSM Parameter Path | Description | Consumer (`/run/secrets/...`) |
|---|---|---|
| `/vixygrey-server/secrets/wireguard/server_private_key` | WireGuard `wg0` server private key | `wg-server-private-key` |
| `/vixygrey-server/secrets/wireguard/server_public_key` | WireGuard `wg0` server public key | Client profiles / verify |
| `/vixygrey-server/secrets/wireguard/peer_phone_pubkey` | Phone (`10.8.0.2/32`) public key | `wireguard.nix` |
| `/vixygrey-server/secrets/wireguard/peer_desktop_pubkey` | Desktop (`10.8.0.3/32`) public key | `wireguard.nix` |
| `/vixygrey-server/secrets/wireguard/peer_spare_pubkey` | Spare (`10.8.0.4/32`) public key | `wireguard.nix` |
| `/vixygrey-server/secrets/restic/password` | Shared `rustic`/`restic` repository password | `restic-password` |
| `/vixygrey-server/secrets/soft-serve/admin_ssh_pubkey` | Owner admin SSH public key for `soft-serve` | `soft-serve.nix` |
| `/vixygrey-server/secrets/ntfy/admin_password_hash` | Bcrypt hash for ntfy owner user (`read` on `alerts`, `digest`, `agents`) | `ntfy.env` (`NTFY_AUTH_USERS`) |
| `/vixygrey-server/secrets/ntfy/server_password_hash` | Bcrypt hash for ntfy `server` user | `ntfy.env` (`NTFY_AUTH_USERS`) |
| `/vixygrey-server/secrets/ntfy/server_token` | Plaintext ntfy token (`tk_...`) bound to `server` (`alerts` + `digest`) | `ntfy.env` (`NTFY_AUTH_TOKENS`) + `yozakura` |
| `/vixygrey-server/secrets/ntfy/desktop_password_hash` | Bcrypt hash for ntfy `desktop` user (required by ntfy before token binding) | `ntfy.env` (`NTFY_AUTH_USERS`) |
| `/vixygrey-server/secrets/ntfy/desktop_token` | Plaintext ntfy token (`tk_...`) bound to `desktop` (`write-only` on `agents` & `alerts`; revocable; never in Git or `/nix/store`; client copy in owner's secret manager) | `ntfy.env` (`NTFY_AUTH_TOKENS`) |
| `/vixygrey-server/secrets/stalwart/admin_password` | Stalwart admin/recovery password | Stalwart declarative apply |
| `/vixygrey-server/secrets/stalwart/api_key` | Stalwart management API key | Backup & provisioning |
| `/vixygrey-server/secrets/stalwart/ses_smtp_user` | `ses-smtp-relay` IAM access key ID | `stalwart.env` |
| `/vixygrey-server/secrets/stalwart/ses_smtp_password` | Region-derived SigV4 SES SMTP password | `stalwart.env` |
| `/vixygrey-server/secrets/stalwart/s3_access_key` | Optional `stalwart-s3` key ID (`ADR-0009`) | `stalwart.env` |
| `/vixygrey-server/secrets/stalwart/s3_secret_key` | Optional `stalwart-s3` secret key (`ADR-0009`) | `stalwart.env` |
| `/vixygrey-server/secrets/stalwart/acme_access_key` | Optional `stalwart-acme` key ID (`ADR-0002`) | `stalwart.env` |
| `/vixygrey-server/secrets/stalwart/acme_secret_key` | Optional `stalwart-acme` secret key (`ADR-0002`) | `stalwart.env` |
| `/vixygrey-server/secrets/miniflux/admin_credentials` | `ADMIN_USERNAME` + `ADMIN_PASSWORD` env file | `miniflux-admin` (`adminCredentialsFile`) |
| `/vixygrey-server/secrets/ente/db_password` | PostgreSQL `ente` role password | `ente-db.env` + `museum.yaml` |
| `/vixygrey-server/secrets/ente/key_encryption` | Ente 32-byte base64 encryption key | `museum.yaml` |
| `/vixygrey-server/secrets/ente/key_hash` | Ente 64-byte base64 hash key | `museum.yaml` |
| `/vixygrey-server/secrets/ente/jwt_secret` | Ente 32-byte base64 JWT secret | `museum.yaml` |
| `/vixygrey-server/secrets/ente/smtp_password` | Ente internal SMTP password (`ente@`) | `museum.yaml` + Stalwart plan |
| `/vixygrey-server/secrets/ssh/host_ed25519_key` | Persisted host SSH Ed25519 private key | `ssh-host-ed25519-key` |

*(Client-only encryption keys — `drive-crypt` password/salt, `archive-crypt` password/salt, and **Atuin** shell history encryption key — NEVER enter SSM or `yozakura`.)*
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
5. **SSM Parameter Store Secrets & Deploy Path (isolated prefixes):**
   - `ssm:GetParameter`, `ssm:GetParameters`, `ssm:GetParametersByPath` on **both**:
     - `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/secrets`
     - `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/secrets/*`
   - `ssm:GetParameter` strictly on `arn:aws:ssm:${region}:${account}:parameter/vixygrey-server/deploy/system-path` (for `Selfhost-Switch`).
   - `kms:Decrypt` on `*` conditioned on `kms:ViaService = ssm.${region}.amazonaws.com`.
6. **Route 53 ACME DNS-01 (`ADR-0002`, `ADR-0021` — shared by Stalwart and Wildcard Proxy Cert):**
   - `route53:ChangeResourceRecordSets` on `arn:aws:route53:::hostedzone/${hostedZoneId}` with:
     - `ForAllValues:StringLike`: `{ 'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['_acme-challenge.*'] }`
     - `ForAllValues:StringEquals`: `{ 'route53:ChangeResourceRecordSetsRecordTypes': ['TXT'] }`
   - `route53:GetChange`, `route53:ListResourceRecordSets` on the hosted zone, plus `route53:ListHostedZonesByName` on `*`.
7. **CloudWatch Metrics & Weekly Digest Read-Only Telemetry (`ADR-0021` §6.4):**
   - `cloudwatch:PutMetricData` on `*` conditioned on `cloudwatch:namespace = VixygreyServer`.
   - Read-only digest grants: `ce:GetCostAndUsage`, `ce:GetCostForecast`, `cloudwatch:GetMetricData`, and `cloudwatch:DescribeAlarms`.
8. **Zero Bedrock permissions:** `EC2-VixygreyServer-Role` has no `bedrock:*` grants (`ADR-0004`).

#### Launch Template, Instance, Custom NixOS AMI, and `/srv` Volume

- **Launch Template:** `t4g.medium`, private flake-built NixOS ARM64 AMI (`ec2.MachineImage.genericLinux({ [config.awsRegion]: config.amiId })`), `requireImdsv2: true`, **`httpPutResponseHopLimit: 1`** (tightened with zero OCI containers; raise to `2` only if an OCI container is ever introduced), `creditSpecification: UNLIMITED`, encrypted **30 GB** `gp3` root volume (`deleteOnTermination: true`) for `/nix` and generations.
- **UserData:** Empty or constant (never evaluated as Nix config because `virtualisation.amazon-init.enable = false` is baked into the custom AMI). Day-to-day updates flow exclusively through `Selfhost-Switch` (§2.12, §3.1) with zero instance replacement.
- **Instance Tags:** `Name: yozakura`, `Project: vixygrey-server`, `selfhost: server` (target tag for `Selfhost-Switch` SSM Run Command).
- **Standalone `/srv` Data Volume (`ec2.Volume` + `ec2.CfnVolumeAttachment`):** 40 GB `gp3`, encrypted, `RemovalPolicy.RETAIN`, tagged `Name: yozakura-srv` and `DlmSnapshot: daily`, attached at `/dev/sdf`. NixOS formats it once with filesystem label `srv` (guarded oneshot if `blkid` finds no filesystem) and mounts it via `fileSystems."/srv" = { device = "/dev/disk/by-label/srv"; fsType = "ext4"; options = [ "defaults" "noatime" "nofail" ]; };`.

### 2.8 `DnsMailConstruct` (`cdk/lib/constructs/dns-mail.ts`)

- Looks up the existing zone via `route53.HostedZone.fromLookup(this, 'Zone', { domainName })`.
- **Phase 1 (Always provisioned — public records ONLY per `ADR-0021`):** Creates `A` records (`TTL: 300s` -> Elastic IP) strictly for hostnames tagged `exposure: 'public'` (`mail`, `ntfy`, plus optional HTTPS `autoconfig`). **No public A records** are created for `git`, `rss`, `photos-api`, `atuin`, `files`, `photos`, `albums`, or `links`.
- **Phase 2 (when `enableMailDnsRecords: true`):**
  - Apex `MX`: `10 mail.${domainName}`
  - Apex `TXT` (SPF): `"v=spf1 include:amazonses.com -all"`
  - `_dmarc.${domainName}` `TXT`: `"v=DMARC1; p=${dmarcPolicy}; rua=mailto:dmarc@${domainName}; adkim=s; aspf=r"`
  - Discovery `SRV` records: `_caldavs._tcp`, `_carddavs._tcp` (`0 1 443 mail.${domainName}`), `_imaps._tcp` (`0 1 993 mail.${domainName}`), `_submissions._tcp` (`0 1 465 mail.${domainName}`).
  - `ses.EmailIdentity` for `ses.Identity.publicHostedZone(zone)` with `mailFromDomain: bounce.${domainName}` (auto-publishes 3 Easy DKIM CNAMEs + `bounce.` MX & SPF TXT).

### 2.9 `MonitoringConstruct` (`cdk/lib/constructs/monitoring.ts`)

- **SNS Alert Topic:** Subscribes `config.alertEmail`.
- **CloudWatch Alarms (prefixed `yozakura-` per `ADR-0021`):**
  1. `yozakura-status-check-system`: `StatusCheckFailed_System` (period 1 min, eval 2, >= 1) -> EC2 `RECOVER` action + SNS.
  2. `yozakura-status-check-instance`: `StatusCheckFailed_Instance` (period 1 min, eval 3, >= 1) -> SNS.
  3. `yozakura-cpu-surplus-credits`: `CPUSurplusCreditsCharged` (period 5 min, eval 1, > 0) -> SNS.
  4. `yozakura-backup-heartbeat`: `VixygreyServer` / `BackupSuccess` (`Maximum`, period 26 h, eval 1, < 1, `TreatMissingData.BREACHING`) -> SNS.
- **Route 53 Public Endpoint Health Checks (`VixygreyServerHealthStack` in `us-east-1`, `cdk/lib/health-stack.ts`, `FR-OPS-002`):**
  - Dedicated `us-east-1` stack owning a `us-east-1` SNS topic subscribed to `config.alertEmail` and three Route 53 health checks + `HealthCheckStatus < 1` CloudWatch alarms:
    1. `yozakura-health-mail-https`: HTTPS check on `mail.${domainName}:443` path `/healthz/live` (unauthenticated Stalwart liveness probe returning `200`, explicitly allowlisted in Caddy) -> `us-east-1` alarm -> SNS.
    2. `yozakura-health-mail-smtp`: TCP check on `mail.${domainName}:25` -> `us-east-1` alarm -> SNS.
    3. `yozakura-health-ntfy-https`: HTTPS check on `ntfy.${domainName}:443` path `/v1/health` -> `us-east-1` alarm -> SNS.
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
| `ArchiveWrite` | `s3:ListBucket`, `s3:ListBucketMultipartUploads` on `${bucketPrefix}-archive`; `s3:PutObject`, `s3:GetObject`, `s3:RestoreObject`, `s3:AbortMultipartUpload` on `${bucketPrefix}-archive/*` | `s3:DeleteObject*`, `s3:PutObjectRetention`, `s3:BypassGovernanceRetention`, `s3:PutBucket*` | Desktop `rclone` archive profile only (never phone or EC2) |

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
flake.nix / flake.lock          # pinned to nixos-26.11 + github:vixygrey/vixygrey-linux-setup (theme/palette.json)
nix/
  hosts/server/
    default.nix                 # networking.hostName = "yozakura", nix.gc, auto-optimise-store, boot limit=10
    hardware-ec2.nix            # amazon-image module, virtualisation.amazon-init.enable = false, /srv mount, 2G swap
    users.nix                   # pinned static UIDs/GIDs for every service user + Home Manager admin shell
    firewall.nix                # declarative networking.nftables (6 public ports only) (§3.2)
    wireguard.nix               # networking.wireguard wg0 (10.8.0.1/24, keys from /run/secrets)
    secrets.nix                 # selfhost-secrets.service calling yozakura secrets -> tmpfs /run/secrets (§3.3)
    theme.nix                   # Dracula-Sakura generator from linux-setup theme/palette.json (§4.10)
    backup.nix                  # rustic nightly backup + weekly restic verifier (§5.1)
    digest.nix                  # weekly yozakura digest systemd timer + yozakura motd login hook (§3.4)
    services/                   # blocky, caddy, soft-serve, stalwart, ntfy, postgresql, ente, miniflux, atuin
  pkgs/                         # explicit documented overrides (Stalwart 1.x, yozakura Rust crate)
  lib/                          # shared tagged hostnames, unique loopback port registry (ports.nix), hardening preset, palette helpers
agent/                          # yozakura Rust crate (secrets, digest, motd; aarch64-unknown-linux-musl, rustls-only)
.github/workflows/nix.yml       # PR check (fmt/statix/deadnix/flake check + soft-serve hook test) + main deploy
.github/workflows/ami.yml       # manual-dispatch ARM64 amazon-image build + VM Import + RegisterImage
.github/workflows/flake-update.yml # weekly scheduled flake.lock update PR
```

- **Core NixOS Host Settings (`yozakura`):**
  - `virtualisation.amazon-init.enable = false` (verified exact option name in `nixos-26.11`).
  - `services.amazon-ssm-agent.enable = true` (explicitly enabled; `Selfhost-Switch` and break-glass access depend on it and must not rely on an `amazon-image` default).
  - `system.autoUpgrade.enable = false` (all changes flow through reviewed PRs and CI).
  - `boot.loader.grub.configurationLimit = 10` (or active bootloader equivalent) for instant rollback.
  - `nix.gc = { automatic = true; dates = "weekly"; options = "--delete-older-than 30d"; };` and `nix.settings.auto-optimise-store = true;`.
  - `nix.settings.substituters` includes `s3://${bucketPrefix}-nix-cache?region=us-west-2`; `nix.settings.trusted-public-keys` pins the CI signing public key.
  - `services.chrony` configured with `169.254.169.123 prefer iburst minpoll 4 maxpoll 4`.
  - `services.journald.extraConfig` enforces `SystemMaxUse=256M` and `MaxRetentionSec=14day`.
- **Rollback (`docs/runbooks/rollback.md`):**
  - Documented SSM Run Command executes `nix-env -p /nix/var/nix/profiles/system --rollback && /nix/var/nix/profiles/system/bin/switch-to-configuration switch` without rebuilding or touching S3.

### 3.2 Declarative Host Firewall (`nix/hosts/server/firewall.nix`)

NixOS `networking.nftables.enable = true` owns the complete ruleset (zero public container DNAT; public TCP `22` and `80` removed per `ADR-0021`):

```nft
table inet yozakura {
    chain input {
        type filter hook input priority 0; policy drop;

        ct state established,related accept
        ct state invalid drop
        iifname "lo" accept

        # WireGuard VPN peers (10.8.0.0/24): sshd (:2222), soft-serve (:22), Blocky (:53), reverse proxy (:443)
        iifname "wg0" ip saddr 10.8.0.0/24 accept

        # Public inbound ports (6 rules total: mail + HTTPS 443 + WireGuard; NO public 22 or 80)
        iifname "${uplinkInterface}" tcp dport { 25, 443, 465, 587, 993 } accept
        iifname "${uplinkInterface}" udp dport 51820 accept

        # Essential ICMP
        ip protocol icmp icmp type { echo-request, destination-unreachable, time-exceeded } limit rate 10/second accept
    }

    chain forward {
        type filter hook forward priority 0; policy drop;

        ct state established,related accept
        ct state invalid drop

        # VPN egress only
        iifname "wg0" oifname "${uplinkInterface}" ip saddr 10.8.0.0/24 accept
    }

    chain postrouting {
        type nat hook postrouting priority srcnat; policy accept;

        # Masquerade VPN client traffic strictly on the uplink interface (e.g. ens5)
        ip saddr 10.8.0.0/24 oifname "${uplinkInterface}" masquerade
    }
}
```

- **VPN Port Separation (`10.8.0.1:22` vs `10.8.0.1:2222`):** `soft-serve` SSH binds `10.8.0.1:22` (so Git remotes remain clean `git.<domain>:<repo>.git` with no custom port), while host `services.openssh` binds strictly to `10.8.0.1:2222` ordered after `wg0` (`PermitRootLogin = "no"`, key-only). Neither port is reachable from the internet.

### 3.3 Runtime Secrets Delivery (`nix/hosts/server/secrets.nix`, NFR-SEC-008)

- **Zero secrets in Git or `/nix/store`:** No `sops-nix`, no `agenix`, and no secret values passed into Nix module options that serialize to `/nix/store`.
- **`selfhost-secrets.service`** (`Type=oneshot`, `RemainAfterExit=yes`, `Before=` all secret-consuming services):
  - Runs `yozakura secrets` (from `agent/`, packaged in `nix/pkgs/yozakura.nix`; initial Phase 0.5 bootstrap may use `pkgs.awscli2` until `yozakura` lands).
  - Executes paginated recursive decrypted `GetParametersByPath /vixygrey-server/secrets` via the EC2 instance profile (isolated from CI-writable `/vixygrey-server/deploy/*`) and writes each value atomically into `/run/secrets/<name>` on **tmpfs** (`mode 0400`, owned by the consuming pinned user from `users.nix`).
- Services consume secrets strictly via native `*File` module options (e.g. `adminCredentialsFile`, `privateKeyFile`), systemd `LoadCredential=`, or `EnvironmentFile=/run/secrets/<service>.env`.

### 3.4 Unified Rust Host Binary (`agent/` -> `yozakura`, FR-OPS-001, ADR-0021)

Replaces the legacy `vixygrey-agent` bundle/template engine with a single focused static Rust binary (`aarch64-unknown-linux-musl`, rustls-only, zero OpenSSL, redacting `Debug` secret types, CI checked with `fmt`, `clippy -D warnings`, `test`, `cargo deny`, `cargo audit`):

| Subcommand | Trigger | Responsibility |
|---|---|---|
| `yozakura secrets` | `selfhost-secrets.service` (boot & switch) | Paginated SSM `GetParametersByPath /vixygrey-server/secrets` -> atomic `0400` writes into tmpfs `/run/secrets/<name>` owned by pinned service UIDs (including `/run/secrets/ntfy.env`) |
| `yozakura digest` | `yozakura-digest.timer` (weekly, Sunday evening owner time in UTC) | Gathers last backup age/size + weekly `rustic`/`restic` verify result, `/`, `/srv` & `/nix/store` usage, wildcard & Stalwart cert expiry days, CloudWatch alarm states (`DescribeAlarms`), Cost Explorer MTD spend & forecast highlighting AWS Marketplace / Bedrock (`GetCostAndUsage`, `GetCostForecast`), S3 `BucketSizeBytes` (`GetMetricData`), NixOS generation & flake revision, and pending `flake.lock` PR status -> posts Markdown summary to loopback ntfy topic `digest` (🌸 `cherry_blossom`, `default` priority) |
| `yozakura motd` | Interactive SSH login (`10.8.0.1:2222`) | Prints plain-ANSI Dracula-Sakura status banner: 🌸 header, systemd unit status (rose = up, red = down), last backup age, disk usage, NixOS generation (zero images) |

### 3.5 WireGuard Configuration (`nix/hosts/server/wireguard.nix`)

- Managed declaratively via `networking.wireguard.interfaces.wg0`:
  - `ips = [ "10.8.0.1/24" ]`, `listenPort = 51820`, `privateKeyFile = "/run/secrets/wg-server-private-key"`.
  - Peers `10.8.0.2/32` (`yozakura-phone`), `10.8.0.3/32` (`yozakura-desktop`), `10.8.0.4/32` (`yozakura-spare`) loaded with public keys from SSM without regenerating keys across switches or rebuilds.
### 3.6 Supply-Chain Integrity (`flake.lock` & `nix/pkgs/`, NFR-SEC-005)

- Replaces `host/manifest/binaries.toml`: every host binary (`rustic`, `restic`, `stalwart`, `caddy`, optional `ferron` or `youki`) is pinned cryptographically by `flake.lock` and Nix fixed-output hashes (`nix/pkgs/` overlays for any package newer than `nixos-26.11`).
- CI signs every built closure before uploading to `${bucketPrefix}-nix-cache`; the host rejects unsigned or tampered closures via `trusted-public-keys`.

---

## 4. Native NixOS Services, Systemd Sandboxing, and Dracula-Sakura Theme

### 4.1 Native Module Matrix, Memory Budget (~1.3 GB), and Systemd Hardening (`NFR-SEC-003`, `NFR-SEC-007`, `NFR-RES-001`)

- **100% Native NixOS Modules (Zero OCI Containers):** Dropping FreshRSS, Linkding, and Ente web leaves every host service on a native `nixos-26.11` module. `ADR-0018` C4 (`youki`) is N/A unless an OCI container is added later.
- **Hardening preset (`nix/lib/hardening.nix`):** Every native service applies `ProtectSystem = "strict"`, `PrivateTmp = true`, `NoNewPrivileges = true`, `ProtectHome = true`, `ProtectKernelTunables = true`, `ProtectControlGroups = true`, minimal `CapabilityBoundingSet`, `ReadWritePaths = [ "/srv/<service>" ]`, `MemoryMax = "<cap>"`, `OnFailure = [ "notify-ntfy@%n.service" ]` (except `ntfy-sh`), and `DynamicUser = true` where persistent ownership permits. Target `systemd-analyze security <unit>` exposure score `<= 4.0`.
- **Loopback Port Registry (`nix/lib/ports.nix`):** Single attrset defining every loopback/VPN service port (`stalwartHttp = 8080`, `miniflux = 8081`, `enteMuseum = 8082`, `atuin = 8888`, `ntfy = 2586`, `softServeHttp = 23232`, `softServeSsh = 22`, `sshd = 2222`, `blocky = 53`) with an evaluation-time Nix assertion guaranteeing zero port collisions across services (`nix flake check` fails on any collision).
- **Verified `nixos-26.11` Service Matrix & ~1.3 GB Memory Budget:**

| Service | NixOS Module (`nixos-26.11`) | `MemoryMax` | Exposure / Listener | State Dir (`/srv`) | Notes |
|---|---|---|---|---|---|
| **Reverse Proxy** | `services.caddy` (`2.11.9`, Route 53 DNS-01) | `64M` | Public `:443/tcp` (`mail.`, `ntfy.`); VPN `:443/tcp` (`git.`, `rss.`, `photos-api.`, `atuin.`) | `/srv/caddy` | `httpPort = null`; wildcard `*.<domain>` cert; themed HTML error pages; `ferron` deferred in App. A |
| **Stalwart** | `services.stalwart` *(1.x overlay in `nix/pkgs/`)* | `384M` | Public `:25,:465,:587,:993`; `127.0.0.1:8080` | `/srv/stalwart` + S3 `mail-blobs` | ACME DNS-01 (`ADR-0002`); S3 blobs; SES `:587`; CalDAV VTODO tasks; `/healthz/live` |
| **Git Hosting** | `services.soft-serve` (`0.12.4`) | `64M` | VPN `10.8.0.1:22` (SSH); `127.0.0.1:23232` (HTTPS Git) | `/srv/soft-serve` | Secrets, Obsidian vault, `chezmoi`, private repos; `pre-receive` hook; per-device users |
| **ntfy** | `services.ntfy-sh` (`2.38.3`) | `48M` | Public `ntfy.` (via proxy); `127.0.0.1:2586` | `/srv/ntfy` | `environmentFile = "/run/secrets/ntfy.env"`; UnifiedPush `*:up*:wo`, `server` (`alerts`/`digest`), `desktop` (`agents`/`alerts`) |
| **Blocky DNS** | `services.blocky` (`0.20.0`) | `160M` | VPN `10.8.0.1:53` (TCP/UDP) | — | Pinned to `nixos-26.11` `0.20.0` (overlay if newer features needed); split-horizon from tagged list |
| **Ente API** | `services.ente` (`museum` only; web dropped) | `192M` | VPN `photos-api.` (`127.0.0.1:8082`) | S3 `ente-photos` + Postgres | API-only; IMDSv2 test (`ADR-0003`); SMTP OTP via Stalwart |
| **PostgreSQL** | `services.postgresql` (`postgresql_16`) | `256M` | Local `/run/postgresql` socket only | `/srv/postgresql` | Shared DB for Ente, Miniflux, and Atuin (`pg_dumpall` nightly) |
| **Miniflux** | `services.miniflux` (`2.3.6`) | `64M` | VPN `rss.` (`127.0.0.1:8081`) | Postgres (`miniflux` DB) | Native + Fever + GReader APIs; Dracula-Sakura CSS via API |
| **Atuin** | `services.atuin` (`18.26.0`) | `64M` | VPN `atuin.` (`127.0.0.1:8888`) | Postgres (`atuin` DB) | E2E encrypted shell history; `openRegistration = false` |
| **Core Infra** | `wireguard`, `nftables`, `openssh` (`10.8.0.1:2222`), `amazon-ssm-agent`, `chrony`, `journald`, `backup.nix`, `yozakura` | OS | UDP `51820`; VPN `10.8.0.1:2222` | `/srv/_dumps` -> S3 | Total service caps = **1,296 MB (~1.3 GB)**; Phase 5 7-day sizing check for `t4g.small` option |

### 4.2 Blocky Split-Horizon DNS (`nix/hosts/server/services/blocky.nix`)

- Listens on `10.8.0.1:53` (TCP/UDP) ordered after `wg0`.
- `customDNS.mapping` is generated directly in Nix from `nix/lib/hostnames.nix` (matching CDK's tagged `serviceHostnames` list): maps **both** `public` (`mail`, `ntfy`, optional `autoconfig`) and `vpn` (`git`, `rss`, `photos-api`, `atuin`) names to `10.8.0.1`.
- Upstreams: DoH (`https://dns.quad9.net/dns-query`, `https://cloudflare-dns.com/dns-query`); blocklists: StevenBlack + OISD.

### 4.3 Reverse Proxy & Wildcard DNS-01 TLS (`nix/hosts/server/services/caddy.nix`, Appendix A)

- **Active proxy:** `services.caddy` (`2.11.9`) with `httpPort = null` (no port `80`), terminating `:443/tcp` only (`protocols h1 h2`, zero HTTP/3 UDP `443`, access logs disabled per `NFR-PRIV-001`).
- **Wildcard Certificate (`*.<domain>` via DNS-01):** Obtained via `pkgs.caddy.withPlugins` (`github.com/caddy-dns/route53`) or NixOS native `security.acme` (`dnsProvider = "route53"`, `useACMEHost`) using the instance role's `_acme-challenge.*` `TXT`-only IAM scope. CT logs expose only `*.<domain>`, hiding internal subdomains (`git.`, `rss.`, `photos-api.`, `atuin.`).
- **Routing & Access Policy:**
  - `mail.<domain>` (public): `301` redirects `/.well-known/caldav` -> `/dav/cal/` and `/.well-known/carddav` -> `/dav/card/`; allowlists only `/.well-known/*`, `/jmap*`, `/dav/*`, `/auth/*`, and `/healthz/live` (unauthenticated Stalwart liveness probe for Route 53) off-VPN; gates `/admin*` and `/` to `@vpn` (`remote_ip 10.8.0.0/24`, else `404`); forwards direct TCP peer `X-Forwarded-For` to `127.0.0.1:8080`.
  - `ntfy.<domain>` (public): proxies to `127.0.0.1:2586` with unbuffered WebSocket/SSE streaming (>= 1 hour).
  - `git.<domain>` (VPN-only): requires `@vpn` (else `404`), proxies HTTPS Git to `127.0.0.1:23232`.
  - `rss.<domain>` (VPN-only): requires `@vpn` (else `404`), proxies to `127.0.0.1:8081` (Miniflux).
  - `photos-api.<domain>` (VPN-only): requires `@vpn` (else `404`), proxies unbuffered uploads/downloads to `127.0.0.1:8082` (Ente `museum`).
  - `atuin.<domain>` (VPN-only): requires `@vpn` (else `404`), proxies to `127.0.0.1:8888`.
  - Static Dracula-Sakura HTML error pages (`403`, `404`, `502`, maintenance) generated from `palette.json` (`§4.10`) served via `handle_errors` with zero external assets.
- Validated in CI via `caddy validate --config ... --adapter caddyfile`.

### 4.4 `soft-serve` VPN-Only Git Hosting (`nix/hosts/server/services/soft-serve.nix`, ADR-0021)

- Native `services.soft-serve` (`0.12.4`), state in `/srv/soft-serve` (SQLite DB + bare repositories) under pinned UID/GID:
  - `ssh.listen_addr = "10.8.0.1:22"` (`CAP_NET_BIND_SERVICE` only; ordered after `wg0`).
  - `http.listen_addr = "127.0.0.1:23232"`, `http.public_url = "https://git.<domain>"` (proxied over VPN for token-authenticated HTTPS Git, supporting Obsidian mobile Git).
  - `git.enabled = false` (git-daemon off); `anon_access = "no-access"`.
- **Per-Device User Model:** Owner is admin (`initial_admin_keys`). Each device receives a dedicated `soft-serve` user added as a read-write collaborator **only** on the repositories that device requires (e.g. phone gets secrets repo + Obsidian vault, not `chezmoi`). Lost-device revocation deletes that single user.
- **Server-Side Hooks (flake-managed & CI-tested):**
  - `pre-receive` hook rejects non-fast-forward updates and ref deletions on the default branch for the secrets repo, Obsidian vault, and `chezmoi` dotfiles repo. Tested in CI against a throwaway bare repository.
  - Optional `post-receive` mirror hook pushes explicitly allowlisted repos to GitHub (disabled by default).
- **Welcome README:** `config` repo README renders a small 🌸 Dracula-Sakura banner and repository index.

### 4.5 `ntfy` 2.x Declarative Auth, UnifiedPush, `agents` & `digest` (`nix/hosts/server/services/ntfy.nix`)

- Native `services.ntfy-sh` (`2.38.3`) listening on `127.0.0.1:2586` (proxied publicly at `https://ntfy.<domain>` and called locally by `yozakura` and `OnFailure` units), state in `/srv/ntfy`.
- **Secret delivery (zero secrets in `/nix/store`):** `services.ntfy-sh.settings` contains only non-secret fields (`base-url`, `listen-http = "127.0.0.1:2586"`, `behind-proxy = true`, `auth-default-access = "deny-all"`, `enable-signup = false`). Because `ntfy` validates access tokens in plaintext (only passwords are bcrypt), `yozakura secrets` renders `/run/secrets/ntfy.env` (`0400`, owned by `ntfy-sh`), loaded via `services.ntfy-sh.environmentFile = "/run/secrets/ntfy.env"`, setting:
  - `NTFY_AUTH_USERS`: `admin:<bcrypt>:admin,server:<bcrypt>:user,desktop:<bcrypt>:user`
  - `NTFY_AUTH_ACCESS`: `*:up*:write-only,server:alerts:wo,server:digest:wo,desktop:agents:wo,desktop:alerts:wo`
  - `NTFY_AUTH_TOKENS`: `server:<server_token>:host-alerts,desktop:<desktop_token>:desktop`
- The `desktop` token is write-only on `agents` and `alerts` (serving both AI harness pushes and desktop `rclone bisync` failure alerts), individually revocable, stored as an SSM `SecureString` under `/vixygrey-server/secrets/ntfy/desktop_token` (never in Git or `/nix/store`), with the client's copy in the owner's secret manager.
- `agents` convention (`ADR-0021` §6.2): project-prefixed title; priorities `default` (done), `high` (needs input), `urgent` (failed); tags 🌸 `cherry_blossom` (done / digest), ❓ (needs input), 🦇 `bat` (failed); optional click URL.
### 4.6 Stalwart 1.x Mail, Calendar, Contacts & CalDAV Tasks (`nix/hosts/server/services/stalwart.nix`)

- Native `services.stalwart` pinned to the **1.x** stable release via `nix/pkgs/` overlay, listening on `:25`, `:465`, `:587`, `:993` TCP and `127.0.0.1:8080`, state in `/srv/stalwart` + S3 `${bucketPrefix}-mail-blobs`.
- Declarative configuration (`config.json` RocksDB bootstrap + idempotent NDJSON plan):
  - Route 53 ACME DNS-01 certificate for `mail.<domain>` (`ADR-0002`); SES `:587` outbound relay with Easy DKIM (no double-signing); S3 blob store (`verifyAfterWrite: false`, `ADR-0009`); built-in online RocksDB backup to `/srv/_dumps/stalwart`; `Auto-ban` enabled with trusted proxy `X-Forwarded-For`; console logging at `info` level (`NFR-PRIV-001`).
  - Internal SMTP relay account provisioned strictly for `ente@<domain>` (Forgejo and SFTPGo accounts removed).
  - **CalDAV VTODO Tasks (`ADR-0021` §6.1):** Default VTODO task list provisioned on Stalwart CalDAV; VTODO compatibility verified against pinned 1.x release and recorded in `ADR-0021` `## Outcome`.

### 4.7 Miniflux VPN-Only RSS Reader (`nix/hosts/server/services/miniflux.nix`, ADR-0021)

- Native `services.miniflux` (`2.3.6`) replacing FreshRSS (Linkding dropped; bookmarks live in Obsidian vault):
  - Listens on `127.0.0.1:8081` (`LISTEN_ADDR = "127.0.0.1:8081"`, distinct from Stalwart HTTP `:8080`), proxied VPN-only at `https://rss.<domain>`.
  - Uses its own local database and role (`createDatabaseLocally = true`, `user=miniflux host=/run/postgresql dbname=miniflux`) on shared `postgresql_16`.
  - `adminCredentialsFile = "/run/secrets/miniflux-admin"` (`CREATE_ADMIN = 1`).
  - Exposes Miniflux native API (desktop), Fever API, and Google Reader API (phone).
  - Post-switch oneshot idempotently applies the Nix-generated Dracula-Sakura stylesheet (`§4.10`) to the owner's user via Miniflux API.

### 4.8 Shared PostgreSQL & Ente API-Only (`nix/hosts/server/services/{postgresql,ente}.nix`, ADR-0021)

- **`services.postgresql` (`pkgs.postgresql_16` explicitly pinned):** State in `/srv/postgresql`, local Unix socket `/run/postgresql` only (no public/network listen). Hosts three databases: `ente`, `miniflux`, and `atuin` (all backed up nightly in one `pg_dumpall | zstd`, and upgraded together on major PostgreSQL upgrades).
- **`services.ente` (`museum` API only; web apps dropped):** Listens on `127.0.0.1:8082`, proxied VPN-only at `https://photos-api.<domain>`. `museum.yaml` sets API origin `https://photos-api.<domain>`, removes `apps.public-albums` and web origins, loads secrets from `/run/secrets`, relays OTP emails via local Stalwart `:587`, and targets `${bucketPrefix}-ente-photos` (testing IMDSv2 first per `ADR-0003`, verifying Electron desktop direct-upload CORS per `ADR-0021`).

### 4.9 Atuin VPN-Only Shell History Sync (`nix/hosts/server/services/atuin.nix`, ADR-0021)

- Native `services.atuin` (`18.26.0`), listening on `127.0.0.1:8888` (`openFirewall = false`), proxied VPN-only at `https://atuin.<domain>`.
- Backed by shared `postgresql_16` (`database.createLocally = true`, `postgresql:///atuin?host=/run/postgresql`, included automatically in nightly `pg_dumpall`).
- `openRegistration = false` once the owner's account is registered.
- Shell history is end-to-end encrypted client-side; the Atuin encryption key stays strictly on devices, in the Git-synced secret manager, and in `docs/runbooks/crypt-key-escrow.md`.

### 4.10 Dracula-Sakura Theme & `yozakura` Identity (`nix/hosts/server/theme.nix`, ADR-0021)

- **Single source of truth:** Pinned flake input `linux-setup` (`github:vixygrey/vixygrey-linux-setup`, `flake = false`) parsed via `builtins.fromJSON (builtins.readFile "${inputs.linux-setup}/theme/palette.json")`. Zero hard-coded hex colors anywhere in `nix/`.
- **Generated surfaces:**
  1. **Host identity:** `networking.hostName = "yozakura"`, alarm prefix `yozakura-*`, ntfy titles, WireGuard peer comments.
  2. **Admin shell (Home Manager):** Applies `dotfiles/.config/starship.toml`, `btop/btop.conf` + `dracula-sakura.theme`, and `bat/config` + `Dracula-Sakura.tmTheme` directly from `inputs.linux-setup`.
  3. **Dynamic MOTD:** `yozakura motd` invoked on interactive SSH login (`10.8.0.1:2222`).
  4. **Proxy error pages:** Static HTML `403`, `404`, `502`, and maintenance pages generated at Nix eval time from `palette.json` (`bg`, `panel`, `fg`, `rose`), zero external assets.
  5. **Miniflux stylesheet:** CSS generated from `palette.json` and pushed via API on switch.
  6. **ntfy & `soft-serve`:** Tag conventions (🌸 `cherry_blossom`, 🦇 `bat`, ❓) and `soft-serve` welcome README banner.

### 4.11 Client-Side Encrypted File Storage and Cold Archive (`rclone crypt`, ADR-0019)

Personal documents, on-demand video/media, and cold zipped archives bypass `yozakura` completely and talk directly to S3 over HTTPS using `rclone` (verified against `rclone v1.76.1`, AWS SDK for Go v2):

- **Two isolated crypt remotes (`clients/desktop/rclone.conf.example`):**
  - `drive-s3` (`type = s3`, `provider = AWS`, `env_auth = true`, `profile = vixygrey-drive`, `region = us-west-2`, `server_side_encryption = AES256`) wrapped by `drive-crypt` (`type = crypt`, `remote = drive-s3:${BUCKET_PREFIX}-drive`, `filename_encryption = standard`, `directory_name_encryption = true`, distinct `password` + `password2`).
  - `archive-s3` (`type = s3`, `provider = AWS`, `env_auth = true`, `profile = vixygrey-archive`, `region = us-west-2`, `storage_class = DEEP_ARCHIVE`, `server_side_encryption = AES256`) wrapped by `archive-crypt` (`type = crypt`, `remote = archive-s3:${BUCKET_PREFIX}-archive`, `filename_encryption = standard`, `directory_name_encryption = true`, independent `password` + `password2`).
  - `env_auth = true` with `profile` natively loads IAM Identity Center SSO profiles from `~/.aws/config` via AWS SDK for Go v2; `aws configure export-credentials` is documented as a fallback if needed.
- **Desktop scheduled document sync (`bisync`):**
  - User-level systemd timer (Linux) or `launchd` agent (macOS) runs every 10 minutes between `~/Documents` and `drive-crypt:docs` with `--check-access` (requires `RCLONE_TEST` sentinel on both sides), `--max-delete 10`, `--resilient`, `--recover`, and `--conflict-resolve none` (retains both conflicting files).
  - Initial setup runs `--resync --dry-run` then `--resync` once (`docs/runbooks/rclone-sync.md`).
  - Because there is no server-side heartbeat for client sync, the desktop timer's failure hook posts directly to `https://ntfy.${DOMAIN_NAME}/alerts` using the revocable write-only `desktop` ntfy token (`§4.5`).
- **Desktop media (not synced):** Uploaded once to `drive-crypt:media` and accessed via `rclone mount drive-crypt:media ~/Media --vfs-cache-mode full` or `rclone copy`. Note egress impact against the 100 GB/month AWS free transfer allowance.
- **Desktop cold archives:** Uploaded via `rclone copy <archive.zip> archive-crypt:<project>/ --s3-storage-class DEEP_ARCHIVE` (Object Lock buckets reject `PutObject` without checksum headers; verify both single-part and multipart uploads during `T3.5.3` and `T5.6`); restored via `rclone backend restore archive-crypt:<project>/<archive.zip> -o lifetime=7 -o priority=Standard` followed by `rclone copy` after thaw (`docs/runbooks/archive-restore.md`).
- **Phone (Termux):** On-demand `rclone ls` / `rclone copy` against `drive-crypt:` only (using IAM Identity Center device-code login, or the documented `vixygrey-server-phone-drive` fallback IAM user stored in the phone's secret manager entry). Zero background sync and zero archive access.
- **Key custody (`docs/runbooks/crypt-key-escrow.md`):** `drive-crypt` password/salt, `archive-crypt` password/salt, **Atuin** shell history encryption key (`ADR-0021`), and `rustic`/`restic` repository password are stored in the Git-synced secret manager AND in offline physical/hardware escrow. Client keys never touch AWS SSM or `yozakura`.

---

## 5. Backup, Recovery, Scripts, and Governance Operations

### 5.1 Nightly Backup Pipeline (`nix/hosts/server/backup.nix`, `rustic` + `restic`, ADR-0018 C1, ADR-0020)

Declared directly as NixOS `systemd.services.backup` and `systemd.timers.backup` (`OnCalendar = "*-*-* 03:15:00 UTC"`, `Persistent = true`). Invoked inside `systemd-inhibit --what=shutdown --who=vixygrey-backup --why="Nightly S3 backup in progress"` so a scheduled `05:30 UTC` kernel-diff reboot can never interrupt pruning.

Key reliability guarantees:
- Uses `set -Eeuo pipefail` with an `EXIT` trap that delivers failure alerts to loopback ntfy (`http://127.0.0.1:2586/alerts`) and guarantees cleanup.
- Never auto-runs repository `init` (one-time runbook step).
- Dumps live SQLite databases (`sqlite3 .backup` for `soft-serve` and `ntfy`), shared PostgreSQL (`pg_dumpall | zstd` covering Ente, Miniflux, and Atuin), and Stalwart 1.x online RocksDB checkpoint backup into `/srv/_dumps` with zero mail downtime.
- Runs Nix-packaged **`rustic`** with `/etc/rustic/vixygrey-server.toml` (referencing tmpfs `/run/secrets/restic-password`, mode `0400`) backing up `/srv` (including `/srv/soft-serve` bare repos and `/srv/_dumps`, excluding live DB files) to `${bucketPrefix}-ec2-backups` via OpenDAL S3 IMDSv2 (empirically verified in `ADR-0018` `## Outcome`). Host OS/service configs come from the Git flake and do not need backing up.
- Retains Nix-packaged **`restic`** as an independent second implementation running weekly `restic check --read-data-subset=5%` (Sundays).
- Publishes `VixygreyServer/BackupSuccess = 1` to CloudWatch and delivers low-priority success (🌸 `cherry_blossom`) / high-priority failure (🦇 `bat`) alerts to loopback ntfy.

### 5.2 Health and Maintenance Systemd Units (`nix/hosts/server/`)

- **`backup.{service,timer}`:** Nightly `rustic` backup + weekly `restic check` (`03:15 UTC`, `Persistent=true`, `systemd-inhibit`, `OnFailure=notify-ntfy@%n.service`).
- **`yozakura-digest.{service,timer}`:** Weekly (Sunday evening owner time in UTC); runs `yozakura digest` posting Markdown health/cost/cert/backup/flake summary to loopback ntfy topic `digest` (🌸 `cherry_blossom`).
- **`notify-ntfy@.service`:** Triggered by `OnFailure=notify-ntfy@%n.service`; posts high-priority alert (🦇 `bat`) to `http://127.0.0.1:2586/alerts` using `/run/secrets/ntfy-server-token`.
- **`disk-check.{service,timer}`:** Every 6 hours; alerts ntfy and publishes `VixygreyServer/DiskUsagePercent` if `/` or `/srv` exceeds `75%`.
- **`cert-check.{service,timer}`:** Daily; checks wildcard `*.<domain>` and Stalwart `mail.<domain>` (`127.0.0.1:993`) certificate expiry (`< 14 days` alerts ntfy; exact days-to-expiry feed `yozakura digest`).
- **`nix-gc.timer`:** Weekly (`nix.gc`, `--delete-older-than 30d`) + store optimisation to keep the 30 GB root volume clean.
- **Kernel-diff reboot:** Triggered by `Selfhost-Switch` only when `/run/booted-system/kernel` != `/run/current-system/kernel`, scheduled for `05:30 UTC` post-backup window.

### 5.3 Operator Scripts (`scripts/`)

1. **`scripts/gen-wireguard.sh`:** Generates server + peer WireGuard keypairs once into `.secrets/wireguard/` and writes all rendered private-key-bearing client profiles strictly into `.secrets/clients/` with `yozakura` peer comments.
2. **`scripts/seed-secrets.sh`:**
   - Seeds `/vixygrey-server/*` `SecureString` parameters (`--no-overwrite` default; `--force` to rotate), including `soft-serve` admin key, `ntfy` hashes/tokens, Miniflux admin credentials, and Ente/Stalwart secrets.
   - Automates AWS SES SigV4 SMTP password derivation for `ses-smtp-relay` and uploads `ses_smtp_user` + `ses_smtp_password` directly to SSM.
   - Never prints the `rustic`/`restic` repository password to stdout/scrollback (pipes to secret manager CLI or `0600 .secrets/escrow-once.txt`).
3. **`scripts/verify.sh`:** Automates public DNS (`1.1.1.1`: `mail.`/`ntfy.` -> EIP, `NXDOMAIN` for `git.`/`rss.`/`photos-api.`/`atuin.`) & split-horizon DNS (`10.8.0.1`: all hostnames -> `10.8.0.1`), external `nmap` 6-port verification (confirming TCP `22` and `80` are filtered), off-VPN (`404`, incl. spoofed `X-Forwarded-For`) vs on-VPN (`200`) checks, `systemd-analyze security` (`<= 4.0`), wildcard & Stalwart TLS validity, Chrony sync, `rustic`/`restic` cross-check, Route 53 health check status, and CloudWatch `yozakura-*` alarms.
4. **`scripts/check-privacy.sh` & `.githooks/pre-commit`:** Blocks commits containing non-placeholder AWS account IDs (anything other than `123456789012`), non-placeholder hosted zone IDs, real AMI IDs, private key blocks, or unapproved real domains.

### 5.4 Staging Environment and IAM Identity Center Governance

- **Pre-Production Testing:** `cdk/config.staging.json` (gitignored) allows deploying `VixygreyServerStack` and `VixygreyServerReplicaStack` to a separate staging account or subdomain to test CDK changes, custom AMIs, and `Selfhost-Switch` before production rollout, then tearing down staging.
- **IAM Identity Center (`BedrockInvoke`, `DriveSync`, `ArchiveWrite`):** When `ssoInstanceArn` is provided in config, `SsoDeviceAccessConstruct` synthesizes `sso.CfnPermissionSet` resources for `BedrockInvoke` (`ADR-0004`), `DriveSync`, and `ArchiveWrite` (`ADR-0019`). When Identity Center lives in a separate management account, `clients/desktop/{bedrock,drive-sync,archive-write}-permission-set.json` provide the exact auditable inline policies for deployment there.

---

## Appendix A: Reverse Proxy Fallback Specification (Caddy / Ferron)

Per `ADR-0018` (C2), `ADR-0020`, and `ADR-0021`, whichever reverse proxy is not currently active stays documented here as the tested fallback so switching back requires zero redesign:

- **Active Reverse Proxy: Native NixOS Caddy (`nix/hosts/server/services/caddy.nix`):**
  - Retained as active after the `T2.5.5` Ferron `2.8.1` PoC gate failed Criterion 8 (no offline config validation CLI; see `ADR-0018` `## Outcome`).
  - Native `services.caddy` (`2.11.9`, `MemoryMax=64M`, `httpPort = null`, `:443/tcp` only, `protocols h1 h2`, no access logs) with wildcard `*.<domain>` certificate via Route 53 DNS-01 (`pkgs.caddy.withPlugins` or `security.acme`), Dracula-Sakura static error pages, reusable `(vpn_only)` snippet (`not remote_ip 10.8.0.0/24` -> `404`), `(security_headers)`, and `header_up X-Forwarded-For {remote_host}` on `mail.${DOMAIN_NAME}`.
  - Validated in CI via `caddy validate --config ... --adapter caddyfile`.
- **Deferred Rust Candidate: Ferron (`pkgs.ferron` `2.8.1`):**
  - Passed 9/10 `ADR-0018` criteria (`13.73 MB` RSS, TCP-peer `is_not_remote_ip` ignoring spoofed `X-Forwarded-For`, unbuffered streaming, SSE continuity, `301` DAV redirects, `protocols "h1" "h2"`, no access logs), but failed Criterion 8 (no offline CLI config validator in `2.8.1`). Re-evaluate when upstream ships native config validation and Route 53 DNS-01 (or pair with NixOS `security.acme` DNS-01).
