# System Design Specification (SDS)

- **Project:** `selfhost-gateway`
- **Status:** Baseline (Rev 3 aligned)
- **Target Region:** `us-west-2` (primary), `us-east-2` (photo replica)
- **References:** [`OVERVIEW.md`](../OVERVIEW.md), [`specs/requirements.md`](./requirements.md), [`specs/adr/README.md`](./adr/README.md)

---

## 1. System Topology and Trust Boundaries

### 1.1 Network and Trust Zones

| Zone | Network / Interface | Permitted Traffic | Enforcement Layers |
|---|---|---|---|
| **Public Edge** | Internet -> Elastic IP (`eth0`) | TCP `22` (Forgejo Git SSH), `25`, `80`, `443`, `465`, `587`, `993`; UDP `51820` (WireGuard) | 1. AWS Security Group<br>2. Host `nftables` (`inet selfhost`)<br>3. Caddy public-path allowlists<br>4. Socket bind address (`<private-ip>:22` for Forgejo) |
| **VPN Plane** | WireGuard `wg0` (`10.8.0.0/24`, server `10.8.0.1`) | Host SSH (`10.8.0.1:22`), Blocky DNS (`10.8.0.1:53`), Syncthing (`10.8.0.1:8384`, `10.8.0.1:22000`), Caddy admin routes (`remote_ip 10.8.0.0/24`) | 1. Encrypted WireGuard tunnel<br>2. `nftables` (`iifname "wg0" accept`)<br>3. Socket bind address (`10.8.0.1`)<br>4. Blocky split-horizon DNS -> `10.8.0.1`<br>5. Caddy `@vpn remote_ip 10.8.0.0/24` |
| **Container Bridge** | Podman `selfhosted.network` (`10.89.0.0/24`) | East-west HTTP between Caddy and web containers; Postgres `:5432` to `ente-museum`; internal SMTP `:587` to `stalwart` | Rootful Podman netavark bridge; no host port published for internal-only ports |
| **AWS Control Plane** | IAM + VPC Gateway Endpoint + IMDSv2 | S3 bucket R/W via Gateway Endpoint, SSM Parameter Store reads, Route 53 `_acme-challenge` TXT updates, CloudWatch metrics, SSM Session Manager break-glass | IAM instance profile (`EC2-SelfHosted-Role`) with explicit `Deny` on S3 version deletion; IMDSv2 hop limit `2` |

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

    subgraph Host["EC2 t4g.medium (eth0: <private-ip>, wg0: 10.8.0.1)"]
        Blocky["Blocky DNS (10.8.0.1:53)"]
        Sshd["Host sshd (10.8.0.1:22)"]
        Syncthing["Syncthing (10.8.0.1:8384, :22000)"]
        Caddy["Caddy (:80, :443 on 0.0.0.0)"]
        ForgejoSsh["Forgejo SSH (<private-ip>:22)"]
        StalwartMail["Stalwart (:25, :465, :587, :993)"]

        subgraph Bridge["Podman Bridge: selfhosted.network"]
            ForgejoHttp["forgejo:3000"]
            StalwartHttp["stalwart:8080 / :587"]
            Sftpgo["sftpgo:8080"]
            EnteMuseum["ente-museum:8080"]
            EnteWeb["ente-web:3000 / :3002"]
            Postgres["postgres:5432"]
            Ntfy["ntfy:80"]
            Freshrss["freshrss:80"]
            Linkding["linkding:9090"]
        end
    end

    VpnPeer -->|"DNS query"| Blocky
    Blocky -.->|"Resolves *.domain -> 10.8.0.1"| VpnPeer
    VpnPeer -->|"SSH 10.8.0.1:22"| Sshd
    VpnPeer -->|"Sync 10.8.0.1:22000"| Syncthing
    VpnPeer -->|"HTTPS to 10.8.0.1:443 (src 10.8.0.x)"| Caddy
    PubUser -->|"HTTPS to EIP:443 (public paths only)"| Caddy
    PubUser -->|"Git SSH to EIP:22"| ForgejoSsh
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

`cdk/config.json` (copied from `cdk/config.example.json`) is validated at synthesis time against the following TypeScript interface:

```typescript
export interface VpnPeerConfig {
  readonly name: string;        // e.g. "phone", "desktop", "spare"
  readonly address: string;     // e.g. "10.8.0.2/32"
  readonly publicKeySsmPath: string; // e.g. "/selfhost/wireguard/peer_phone_pubkey"
}

export interface SelfhostConfig {
  readonly accountId: string;
  readonly domainName: string;       // e.g. "example.com"
  readonly awsRegion: string;        // "us-west-2" (D10)
  readonly sesRegion: string;        // "us-west-2" (D10)
  readonly replicaRegion: string;    // "us-east-2" (D12)
  readonly alertEmail: string;
  readonly bedrockRegions: string[]; // e.g. ["us-west-2", "us-east-1", "us-east-2"]
  readonly monthlyCostBudgetUsd: number;    // default: 50
  readonly monthlyBedrockBudgetUsd: number; // default: 50
  readonly vpnPeers: VpnPeerConfig[];
  readonly createEnteS3IamUser?: boolean;      // fallback flag (D3), default false
  readonly createStalwartIamUsers?: boolean;   // fallback flag (D2, D9), default false
}
```

### 2.2 Multi-Stack Entrypoint (`cdk/bin/app.ts`)

`cdk/bin/app.ts` loads `cdk/config.json` and instantiates two stacks:

1. `ReplicaStack` (`SelfhostPhotoReplicaStack`) in `env: { account: config.accountId, region: config.replicaRegion }` (`us-east-2`):
   - Provisions `<domain>-ente-photos-replica`.
   - Exports deterministic bucket ARN `arn:aws:s3:::${config.domainName}-ente-photos-replica`.
2. `SelfhostStack` (`SelfhostGatewayStack`) in `env: { account: config.accountId, region: config.awsRegion }` (`us-west-2`):
   - `SelfhostStack.addDependency(replicaStack)` ensures the replica bucket exists before primary bucket replication is configured.
   - Composes the eight domain constructs described in §2.3 to §2.10.

### 2.3 `NetworkingConstruct` (`cdk/lib/constructs/networking.ts`)

- **VPC (`ec2.Vpc`):**
  - `ipAddresses: ec2.IpAddresses.cidr('10.42.0.0/24')`
  - `maxAzs: 1` (`us-west-2a`)
  - `natGateways: 0`
  - `subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }]`
  - `enableDnsHostnames: true`, `enableDnsSupport: true`
- **S3 Gateway Endpoint:**
  - `vpc.addGatewayEndpoint('S3GatewayEndpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 })`
- **Security Group (`ec2.SecurityGroup`):**
  - `allowAllOutbound: true`, `disableInlineRules: false`, IPv4 only (no `Peer.anyIpv6()`).
  - Inbound rules from `ec2.Peer.anyIpv4()`:
    - TCP `22` (`Forgejo Git SSH`)
    - TCP `25` (`Stalwart Inbound SMTP`)
    - TCP `80` (`Caddy HTTP / ACME`)
    - TCP `443` (`Caddy HTTPS`)
    - TCP `465` (`Stalwart SMTPS Submission`)
    - TCP `587` (`Stalwart STARTTLS Submission`)
    - TCP `993` (`Stalwart IMAPS`)
    - UDP `51820` (`WireGuard VPN`)
- **Elastic IP (`ec2.CfnEIP` + `ec2.CfnEIPAssociation`):**
  - `domain: 'vpc'`, `applyRemovalPolicy(cdk.RemovalPolicy.RETAIN)`.
  - Associated with the EC2 instance created in `ComputeConstruct`.

### 2.4 `StorageConstruct` (`cdk/lib/constructs/storage.ts`) & `ReplicaStack` (`cdk/lib/replica-stack.ts`)

#### Primary Buckets (`us-west-2`)

All four primary buckets use a shared helper enforcing:
- `bucketName: `${domainName}-${suffix}``
- `blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL`
- `encryption: s3.BucketEncryption.S3_MANAGED`
- `enforceSSL: true`
- `versioned: true`
- `removalPolicy: cdk.RemovalPolicy.RETAIN`
- `lifecycleRules`:
  - `noncurrentVersionExpiration: cdk.Duration.days(30)`
  - `abortIncompleteMultipartUploadAfter: cdk.Duration.days(7)`

| Construct Property | Bucket Name | Extra Configuration |
|---|---|---|
| `cloudDriveBucket` | `<domain>-cloud-drive` | Standard lifecycle |
| `entePhotosBucket` | `<domain>-ente-photos` | CORS rule (`allowedMethods: [GET, PUT, POST, DELETE, HEAD]`, `allowedOrigins: ['https://photos.<domain>', 'https://albums.<domain>']`, `allowedHeaders: ['*']`, `exposedHeaders: ['ETag']`, `maxAge: 3000`); CRR to `us-east-2` |
| `mailBlobsBucket` | `<domain>-mail-blobs` | Standard lifecycle |
| `backupsBucket` | `<domain>-ec2-backups` | Standard lifecycle; no storage class transitions |

#### Replica Bucket (`us-east-2`) and Cross-Region Replication

- `ReplicaStack` creates `<domain>-ente-photos-replica` with `versioned: true`, `S3_MANAGED`, `BLOCK_ALL`, `enforceSSL: true`, `RETAIN`, and `noncurrentVersionExpiration: cdk.Duration.days(90)`.
- `StorageConstruct` creates an IAM Role `EntePhotosReplicationRole` (`assumedBy: new iam.ServicePrincipal('s3.amazonaws.com')`):
  - Grants `s3:GetReplicationConfiguration`, `s3:ListBucket` on `<domain>-ente-photos`.
  - Grants `s3:GetObjectVersionForReplication`, `s3:GetObjectVersionAcl`, `s3:GetObjectVersionTagging` on `<domain>-ente-photos/*`.
  - Grants `s3:ReplicateObject`, `s3:ReplicateTags`, `s3:ObjectOwnerOverrideToBucketOwner` on `arn:aws:s3:::<domain>-ente-photos-replica/*` (explicitly excluding `s3:ReplicateDelete`).
- Configures `CfnBucket.replicationConfiguration` on `entePhotosBucket`:
  - `Status: 'Enabled'`
  - `Priority: 1`
  - `Filter: { Prefix: '' }`
  - `DeleteMarkerReplication: { Status: 'Disabled' }`
  - `Destination: { Bucket: 'arn:aws:s3:::<domain>-ente-photos-replica' }`

### 2.5 `SecretsConstruct` (`cdk/lib/constructs/secrets.ts`)

#### SSM Parameter Store Schema

All secrets live outside CDK under `/selfhost/*` as `SecureString` parameters created by `scripts/seed-secrets.sh`. `SecretsConstruct` exports the canonical parameter path constants and IAM ARN pattern `arn:aws:ssm:${region}:${account}:parameter/selfhost/*`:

| SSM Parameter Path | Description | Consumer |
|---|---|---|
| `/selfhost/wireguard/server_private_key` | WireGuard `wg0` server private key | `bootstrap.sh` -> `/etc/wireguard/wg0.conf` |
| `/selfhost/wireguard/server_public_key` | WireGuard `wg0` server public key | Client profiles / verification |
| `/selfhost/wireguard/peer_phone_pubkey` | Phone (`10.8.0.2/32`) public key | `/etc/wireguard/wg0.conf` |
| `/selfhost/wireguard/peer_desktop_pubkey` | Desktop (`10.8.0.3/32`) public key | `/etc/wireguard/wg0.conf` |
| `/selfhost/wireguard/peer_spare_pubkey` | Spare (`10.8.0.4/32`) public key | `/etc/wireguard/wg0.conf` |
| `/selfhost/restic/password` | Restic backup repository encryption password | `/etc/selfhost/secrets/restic.password` |
| `/selfhost/forgejo/secret_key` | Forgejo `SECRET_KEY` | `/etc/selfhost/secrets/forgejo.env` |
| `/selfhost/forgejo/internal_token` | Forgejo `INTERNAL_TOKEN` | `/etc/selfhost/secrets/forgejo.env` |
| `/selfhost/forgejo/smtp_password` | Forgejo internal SMTP password (`stalwart:587`) | `/etc/selfhost/secrets/forgejo.env` |
| `/selfhost/ntfy/server_token` | ntfy token (`tk_...`) with write access to `/alerts` | `/etc/selfhost/secrets/ntfy-alert.env` |
| `/selfhost/stalwart/admin_password` | Stalwart fallback admin password hash | `/etc/selfhost/secrets/stalwart.env` |
| `/selfhost/stalwart/ses_smtp_user` | IAM SMTP username for `ses-smtp-relay` | `/etc/selfhost/secrets/stalwart.env` |
| `/selfhost/stalwart/ses_smtp_password` | Derived SES SMTP password | `/etc/selfhost/secrets/stalwart.env` |
| `/selfhost/sftpgo/smtp_password` | SFTPGo internal SMTP password | `/etc/selfhost/secrets/sftpgo.env` |
| `/selfhost/ente/db_password` | Postgres `ente` user password | `/etc/selfhost/secrets/postgres.env`, `museum.yaml` |
| `/selfhost/ente/key_encryption` | Ente 32-byte base64 encryption key | `/etc/selfhost/secrets/museum.yaml` |
| `/selfhost/ente/key_hash` | Ente 64-byte base64 hash key | `/etc/selfhost/secrets/museum.yaml` |
| `/selfhost/ente/jwt_secret` | Ente 32-byte base64 JWT secret | `/etc/selfhost/secrets/museum.yaml` |
| `/selfhost/ente/smtp_password` | Ente internal SMTP password | `/etc/selfhost/secrets/museum.yaml` |
| `/selfhost/ssh/host_ed25519_key` | Optional persisted host SSH private key | `/etc/ssh/ssh_host_ed25519_key` |

#### Scoped IAM Users

1. `ses-smtp-relay` (`iam.User`):
   - Always created.
   - Inline policy permitting `ses:SendRawEmail` and `ses:SendEmail` scoped to `arn:aws:ses:${sesRegion}:${account}:identity/${domainName}`.
2. Optional fallback users (created only if `createEnteS3IamUser` or `createStalwartIamUsers` is enabled in `config.json` per ADR-0002, ADR-0003, ADR-0009):
   - `ente-s3`: S3 R/W on `<domain>-ente-photos` only.
   - `stalwart-acme`: Route 53 DNS-01 `_acme-challenge.*` TXT permissions only.
   - `stalwart-s3`: S3 R/W on `<domain>-mail-blobs` only.

### 2.6 `ConfigBundleConstruct` (`cdk/lib/constructs/config-bundle.ts`)

- Packages `path.join(__dirname, '../../../host')` using `s3_assets.Asset`.
- Exposes `asset.s3BucketName`, `asset.s3ObjectKey`, and `asset.assetHash`.
- Calls `asset.grantRead(instanceRole)`.
- Attaches `asset.assetHash` as a tag (`SelfhostConfigBundleHash`) on the EC2 instance so operators can inspect the deployed bundle revision in AWS Console/CLI without replacing the instance.

### 2.7 `ComputeConstruct` (`cdk/lib/constructs/compute.ts`)

#### IAM Instance Role (`EC2-SelfHosted-Role`)

1. **Managed Policy:** `AmazonSSMManagedInstanceCore` (break-glass SSM Session Manager and Run Command).
2. **Primary S3 Buckets Read/Write:**
   - `Effect: Allow`
   - `Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload']` on `arn:aws:s3:::<bucket>/*` for `cloud-drive`, `ente-photos`, `mail-blobs`, `ec2-backups`.
   - `Action: ['s3:ListBucket', 's3:ListBucketMultipartUploads', 's3:GetBucketLocation']` on the four bucket ARNs.
3. **Explicit S3 Version-Purge and Tamper Deny:**
   - `Effect: Deny`
   - `Action: ['s3:DeleteObjectVersion', 's3:PutBucketVersioning', 's3:PutLifecycleConfiguration', 's3:PutBucketPolicy', 's3:DeleteBucket']`
   - `Resource`: all four primary bucket ARNs and `/*` object ARNs.
4. **SSM Parameter Store Secrets:**
   - `Effect: Allow`
   - `Action: ['ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath']` on `arn:aws:ssm:${region}:${account}:parameter/selfhost/*`.
   - `Action: ['kms:Decrypt']` on `*` with condition `kms:ViaService = ssm.${region}.amazonaws.com`.
5. **Route 53 ACME DNS-01 (ADR-0002):**
   - `Effect: Allow`
   - `Action: ['route53:ChangeResourceRecordSets']` on `arn:aws:route53:::hostedzone/${hostedZoneId}` with conditions:
     - `ForAllValues:StringLike`: `{ 'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['_acme-challenge.*'] }`
     - `ForAllValues:StringEquals`: `{ 'route53:ChangeResourceRecordSetsRecordTypes': ['TXT'] }`
   - `Action: ['route53:GetChange', 'route53:ListResourceRecordSets']` on `*` / hosted zone ARN, plus `route53:ListHostedZonesByName` on `*`.
6. **CloudWatch Custom Heartbeat Metric:**
   - `Effect: Allow`
   - `Action: ['cloudwatch:PutMetricData']` on `*` with condition `StringEquals: { 'cloudwatch:namespace': 'SelfHost' }`.

#### Launch Template, Instance, and `/srv` Data Volume

- **Launch Template (`ec2.LaunchTemplate`):**
  - `instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MEDIUM)`
  - `machineImage: ec2.MachineImage.fromSsmParameter('/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id')`
  - `requireImdsv2: true`
  - `httpPutResponseHopLimit: 2`
  - `creditSpecification: ec2.CpuCredits.UNLIMITED`
  - `blockDevices`: root `/dev/sda1`, 20 GB `gp3`, encrypted, `deleteOnTermination: true`.
- **Dedicated `/srv` Data Volume (`ec2.Volume` + `ec2.CfnVolumeAttachment`):**
  - 40 GB `gp3`, encrypted, in the single VPC availability zone, `removalPolicy: cdk.RemovalPolicy.RETAIN`.
  - Tagged with `SelfhostVolume: srv-data` and `DlmSnapshot: daily` (targeted by DLM in `MonitoringConstruct`).
  - Attached to the instance as `/dev/sdf` (exposed in Ubuntu 24.04 Nitro as `/dev/nvme1n1`).
- **UserData Loader (`< 2 KB`):**
  ```bash
  #!/usr/bin/env bash
  set -euo pipefail
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq unzip jq curl ca-certificates
  if ! command -v aws >/dev/null 2>&1; then
    curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip" -o /tmp/awscliv2.zip
    unzip -q -o /tmp/awscliv2.zip -d /tmp
    /tmp/aws/install --update
    rm -rf /tmp/aws /tmp/awscliv2.zip
  fi
  mkdir -p /opt/selfhost
  aws s3 cp "s3://${ASSET_BUCKET}/${ASSET_KEY}" /opt/selfhost/bundle.zip --region "${AWS_REGION}"
  unzip -q -o /opt/selfhost/bundle.zip -d /opt/selfhost/host
  chmod +x /opt/selfhost/host/bootstrap.sh
  DOMAIN_NAME="${DOMAIN_NAME}" AWS_REGION="${AWS_REGION}" SES_REGION="${SES_REGION}" \
    HOSTED_ZONE_ID="${HOSTED_ZONE_ID}" /opt/selfhost/host/bootstrap.sh
  ```

### 2.8 `DnsMailConstruct` (`cdk/lib/constructs/dns-mail.ts`)

- Looks up the existing public zone via `route53.HostedZone.fromLookup(this, 'Zone', { domainName })`.
- **A Records (`TTL: 300s` -> Elastic IP):**
  - `mail`, `git`, `files`, `photos`, `photos-api`, `albums`, `ntfy`, `rss`, `links`, `autoconfig`.
- **Mail Routing & Policy Records:**
  - Apex `MX`: priority `10`, host `mail.${domainName}`.
  - Apex `TXT` (SPF): `"v=spf1 include:amazonses.com -all"`.
  - `_dmarc.${domainName}` `TXT`: `"v=DMARC1; p=none; rua=mailto:dmarc@${domainName}; adkim=s; aspf=r"` (configurable to `p=quarantine` after warm-up).
- **Discovery SRV Records:**
  - `_caldavs._tcp.${domainName}` -> `0 1 443 mail.${domainName}`
  - `_carddavs._tcp.${domainName}` -> `0 1 443 mail.${domainName}`
  - `_imaps._tcp.${domainName}` -> `0 1 993 mail.${domainName}`
  - `_submissions._tcp.${domainName}` -> `0 1 465 mail.${domainName}`
- **Amazon SES Identity (`ses.EmailIdentity`):**
  - `identity: ses.Identity.publicHostedZone(zone)` (automatically publishes the 3 Easy DKIM CNAME records and `bounce.${domainName}` MX + SPF TXT records).
  - `mailFromDomain: `bounce.${domainName}``
  - `mailFromBehaviorOnMxFailure: ses.MailFromBehaviorOnMxFailure.USE_DEFAULT_VALUE`

### 2.9 `MonitoringConstruct` (`cdk/lib/constructs/monitoring.ts`)

- **Alert SNS Topic:** `sns.Topic` with `sns_subscriptions.EmailSubscription(config.alertEmail)`.
- **CloudWatch Alarms:**
  1. `SystemStatusAlarm`: metric `AWS/EC2` `StatusCheckFailed_System` (period 1 min, evaluationPeriods 2, threshold >= 1). Actions: `new cw_actions.Ec2Action(cw_actions.Ec2InstanceAction.RECOVER)` and `new cw_actions.SnsAction(alertTopic)`.
  2. `InstanceStatusAlarm`: metric `AWS/EC2` `StatusCheckFailed_Instance` (period 1 min, evaluationPeriods 3, threshold >= 1). Action: `SnsAction(alertTopic)`.
  3. `CpuSurplusAlarm`: metric `AWS/EC2` `CPUSurplusCreditsCharged` (period 5 min, evaluationPeriods 1, threshold > 0). Action: `SnsAction(alertTopic)`.
  4. `BackupHeartbeatAlarm`: metric `SelfHost` `BackupSuccess` (`statistic: 'Maximum'`, period 26 hours, evaluationPeriods 1, threshold < 1, `treatMissingData: cloudwatch.TreatMissingData.BREACHING`). Action: `SnsAction(alertTopic)`.
- **DLM Snapshot Policy (`dlm.CfnLifecyclePolicy`):**
  - Targets volumes tagged `DlmSnapshot: daily`.
  - Runs daily at `04:00 UTC` (45 minutes after nightly restic backup), retaining `7` snapshots.

### 2.10 `BudgetsConstruct` (`cdk/lib/constructs/budgets.ts`)

1. `MonthlyTotalCostBudget` (`budgets.CfnBudget`):
   - `budgetType: 'COST'`, `timeUnit: 'MONTHLY'`, limit `config.monthlyCostBudgetUsd` (`$50`).
   - Notifications to `alertEmail` at `80%` `ACTUAL` and `100%` `FORECASTED`.
2. `MonthlyDataTransferOutBudget` (`budgets.CfnBudget`):
   - `budgetType: 'USAGE'`, `timeUnit: 'MONTHLY'`, limit `100` `GB`, filtered on `UsageType:DataTransfer-Out-Bytes`.
   - Notifications to `alertEmail` at `70%` (`70 GB`) and `90%` (`90 GB`) `ACTUAL`.
3. `MonthlyBedrockCostBudget` (`budgets.CfnBudget`):
   - `budgetType: 'COST'`, `timeUnit: 'MONTHLY'`, limit `config.monthlyBedrockBudgetUsd`, filtered on `Service: Amazon Bedrock`.
   - Notifications to `alertEmail` at `80%` `ACTUAL` and `100%` `FORECASTED`.

---

## 3. Host Bootstrap and OS Hardening (`host/`)

### 3.1 Idempotent Bootstrap Pipeline (`host/bootstrap.sh`)

`host/bootstrap.sh` runs at first boot via UserData and on subsequent config updates via SSH or SSM Run Command. It writes persistent environment parameters (`DOMAIN_NAME`, `AWS_REGION`, `SES_REGION`, `HOSTED_ZONE_ID`, `PRIVATE_IP`) to `/etc/selfhost/host.env` so re-runs require no arguments.

1. **Stage 1: Package Installation**
   - Installs `podman`, `uidmap`, `slirp4netns`, `aardvark-dns`, `netavark`, `wireguard-tools`, `nftables`, `restic`, `sqlite3`, `zstd`, `jq`, `gettext-base` (`envsubst`), `unattended-upgrades`, `apt-listchanges`.
2. **Stage 2: `/srv` Data Volume and 2 GiB Swap Setup**
   - Resolves the secondary 40 GB EBS block device (`/dev/nvme1n1` or `/dev/sdf`).
   - Checks `blkid`: formats with `mkfs.ext4 -L selfhost-srv` **only if no filesystem header exists** (`blkid` returns non-zero).
   - Adds `LABEL=selfhost-srv /srv ext4 defaults,noatime,nofail 0 2` to `/etc/fstab` and mounts `/srv`.
   - Creates `/swapfile` (2 GiB, `chmod 0600`, `mkswap`, `swapon`) if not already active, and persists `/swapfile none swap sw 0 0` in `/etc/fstab` with `vm.swappiness=10`.
3. **Stage 3: Persistent Directory Tree under `/srv`**
   - Creates `/srv/{caddy/data,caddy/config,blocky,forgejo,ntfy,stalwart,sftpgo,ente/postgres,ente/config,freshrss,linkding,syncthing,_dumps}` and `/etc/selfhost/secrets` (`chmod 0700`).
   - Sets container-expected UID/GID ownership (e.g., `1000:1000` for Forgejo/SFTPGo/Syncthing, `70:70` for Postgres alpine, `33:33` or `www-data` for FreshRSS/Linkding).
4. **Stage 4: Kernel Sysctl and Unattended Upgrades**
   - Installs `/etc/sysctl.d/99-selfhost.conf` (`net.ipv4.ip_forward = 1`, `net.ipv4.conf.all.src_valid_mark = 1`, `vm.swappiness = 10`) and runs `sysctl --system`.
   - Configures `/etc/apt/apt.conf.d/50unattended-upgrades` with `Unattended-Upgrade::Automatic-Reboot "true";` and `Unattended-Upgrade::Automatic-Reboot-Time "04:30";`.
5. **Stage 5: Secret Rendering from SSM Parameter Store**
   - Fetches `/selfhost/*` parameters via `aws ssm get-parameters-by-path --path /selfhost --recursive --with-decryption`.
   - Writes `0600 root:root` secret environment and config files into `/etc/selfhost/secrets/`:
     - `forgejo.env` (`FORGEJO__security__SECRET_KEY`, `FORGEJO__security__INTERNAL_TOKEN`, `FORGEJO__mailer__PASSWD`)
     - `ntfy-alert.env` (`NTFY_TOKEN`)
     - `stalwart.env` (`SES_SMTP_USER`, `SES_SMTP_PASSWORD`, `STALWART_ADMIN_SECRET`)
     - `sftpgo.env` (`SFTPGO_SMTPSERVER__PASSWORD`)
     - `postgres.env` (`POSTGRES_PASSWORD`)
     - `restic.password` (raw restic repository password)
   - Renders `.tmpl` files (`wg0.conf.tmpl`, `Caddyfile.tmpl`, `blocky/config.yml.tmpl`, `forgejo/app.ini.tmpl`, `ntfy/server.yml.tmpl`, `stalwart/config.toml.tmpl`, `sftpgo/sftpgo.json.tmpl`, `ente/museum.yaml.tmpl`) using `envsubst` with an explicit variable list.
6. **Stage 6: WireGuard Activation (`wg0`)**
   - Installs `/etc/wireguard/wg0.conf` (`chmod 0600`).
   - Enables and starts `wg-quick@wg0.service` (or runs `wg syncconf wg0` if already active so connected peers are not dropped).
7. **Stage 7: Host SSH Binding to `10.8.0.1:22`**
   - Because Ubuntu 24.04 uses socket-activated `ssh.socket` by default, `bootstrap.sh` disables `ssh.socket`, installs `/etc/ssh/sshd_config.d/10-selfhost.conf` (`ListenAddress 10.8.0.1`, `Port 22`, `PasswordAuthentication no`, `KbdInteractiveAuthentication no`, `PermitRootLogin no`), and adds a systemd drop-in `/etc/systemd/system/ssh.service.d/override.conf` with `After=wg-quick@wg0.service` and `Requires=wg-quick@wg0.service`.
   - Restarts `ssh.service`, freeing `<private-ip>:22` for Forgejo.
8. **Stage 8: Host Firewall (`nftables`)**
   - Installs `/etc/nftables.d/selfhost.nft`, ensures `/etc/nftables.conf` includes it without flushing Podman's `netavark` tables (`table inet selfhost` is flushed and reloaded in isolation), and enables `nftables.service`.
9. **Stage 9: Podman Quadlets and Systemd Timers**
   - Copies `host/quadlets/*.{network,container}` to `/etc/containers/systemd/`.
   - Copies `host/systemd/*.{service,timer}` to `/etc/systemd/system/` and `host/sbin/backup-to-s3.sh` to `/usr/local/sbin/backup-to-s3.sh` (`chmod 0750`).
   - Runs `systemctl daemon-reload`.
   - Starts `selfhosted-network.service` and active phase Quadlet units, and enables `podman-auto-update.timer`, `restic-backup.timer`, `disk-check.timer`, `cert-check.timer`, and `podman-prune.timer`.

### 3.2 Host Firewall Specification (`host/nftables/selfhost.nft`)

To avoid wiping dynamic container rules created by Podman 4.9 / netavark, `selfhost.nft` creates and flushes only its own `table inet selfhost`:

```nft
table inet selfhost
delete table inet selfhost

table inet selfhost {
    chain input {
        type filter hook input priority 0; policy drop;

        ct state established,related accept
        ct state invalid drop
        iifname "lo" accept

        # Trust WireGuard VPN peers (10.8.0.0/24) for SSH, Blocky DNS, Syncthing, and Caddy admin
        iifname "wg0" ip saddr 10.8.0.0/24 accept

        # Trust Podman container bridge for local DNS / host callbacks
        iifname "podman*" accept

        # Public UDP: WireGuard
        iifname != "wg0" udp dport 51820 accept

        # Public TCP: Forgejo SSH (22) with brute-force rate limit, Mail (25,465,587,993), Web (80,443)
        iifname != "wg0" tcp dport 22 ct state new limit rate 15/minute burst 30 packets accept
        iifname != "wg0" tcp dport { 25, 80, 443, 465, 587, 993 } accept

        # ICMP essentials
        ip protocol icmp icmp type { echo-request, destination-unreachable, time-exceeded } limit rate 10/second accept
    }

    chain forward {
        type filter hook forward priority 0; policy drop;

        ct state established,related accept
        ct state invalid drop

        # VPN client egress to Internet and container bridge traffic
        iifname "wg0" accept
        iifname "podman*" accept
        oifname "podman*" ct state established,related accept
    }

    chain postrouting {
        type nat hook postrouting priority srcnat; policy accept;

        # Masquerade VPN client traffic exiting via the primary ENI
        ip saddr 10.8.0.0/24 oifname != "wg0" masquerade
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

## 4. Podman Quadlets and Application Configuration (`host/quadlets/`, `host/config/`)

### 4.1 Common Quadlet Contract

- All web services join `Network=selfhosted.network` defined in `host/quadlets/selfhosted.network`:
  ```ini
  [Network]
  NetworkName=selfhosted
  Driver=bridge
  Subnet=10.89.0.0/24
  Gateway=10.89.0.1
  ```
- Every `.container` file includes:
  - `[Unit]` with `OnFailure=notify-ntfy@%n.service`
  - `[Container]` with fully-qualified image URI, `AutoUpdate=registry`, `NoNewPrivileges=true`, `DropCapability=ALL`, and `PodmanArgs=--memory=<limit>`
  - `[Service]` with `Restart=on-failure`, `RestartSec=5s`
  - `[Install]` with `WantedBy=multi-user.target`

### 4.2 Blocky Split-Horizon DNS (`blocky.container`, `config/blocky/config.yml.tmpl`)

- **Quadlet (`blocky.container`):**
  - `Image=ghcr.io/0xerr0r/blocky:v0.24`
  - `Requires=wg-quick@wg0.service`, `After=wg-quick@wg0.service`
  - `PublishPort=10.8.0.1:53:53/udp` and `PublishPort=10.8.0.1:53:53/tcp`
  - `AddCapability=NET_BIND_SERVICE`, `ReadOnly=true`, `PodmanArgs=--memory=160m`
  - `Volume=/srv/blocky/config.yml:/app/config.yml:ro`
- **Config (`config/blocky/config.yml.tmpl`):**
  ```yaml
  ports:
    dns: 53
  upstreams:
    groups:
      default:
        - https://dns.quad9.net/dns-query
        - https://cloudflare-dns.com/dns-query
  bootstrapDns:
    - tcp+udp:9.9.9.9
    - tcp+udp:1.1.1.1
  customDNS:
    customTTL: 1m
    filterUnmappedTypes: true
    mapping:
      mail.${DOMAIN_NAME}: 10.8.0.1
      git.${DOMAIN_NAME}: 10.8.0.1
      files.${DOMAIN_NAME}: 10.8.0.1
      photos.${DOMAIN_NAME}: 10.8.0.1
      photos-api.${DOMAIN_NAME}: 10.8.0.1
      albums.${DOMAIN_NAME}: 10.8.0.1
      ntfy.${DOMAIN_NAME}: 10.8.0.1
      rss.${DOMAIN_NAME}: 10.8.0.1
      links.${DOMAIN_NAME}: 10.8.0.1
  blocking:
    denylists:
      ads:
        - https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts
        - https://big.oisd.nl/domainswild
    clientGroupsBlock:
      default:
        - ads
  ```

### 4.3 Caddy Reverse Proxy (`caddy.container`, `config/caddy/Caddyfile.tmpl`)

- **Quadlet (`caddy.container`):**
  - `Image=docker.io/library/caddy:2-alpine`
  - `Network=selfhosted.network`
  - `PublishPort=80:80/tcp`, `PublishPort=443:443/tcp`, `PublishPort=443:443/udp`
  - `AddCapability=NET_BIND_SERVICE`, `PodmanArgs=--memory=64m`
  - `Volume=/etc/selfhost/config/caddy/Caddyfile:/etc/caddy/Caddyfile:ro`
  - `Volume=/srv/caddy/data:/data`, `Volume=/srv/caddy/config:/config`
- **Caddyfile (`config/caddy/Caddyfile.tmpl`):**
  ```caddyfile
  {
      email admin@${DOMAIN_NAME}
  }

  (vpn_only) {
      @not_vpn not remote_ip 10.8.0.0/24
      respond @not_vpn 404
  }

  git.${DOMAIN_NAME} {
      @admin path /admin* /-/admin*
      handle @admin {
          import vpn_only
          reverse_proxy forgejo:3000
      }
      reverse_proxy forgejo:3000
  }

  ntfy.${DOMAIN_NAME} {
      reverse_proxy ntfy:80
  }

  mail.${DOMAIN_NAME} {
      redir /.well-known/caldav /dav/cal/ 301
      redir /.well-known/carddav /dav/card/ 301
      @public path /.well-known/* /jmap* /dav/* /auth/*
      handle @public {
          reverse_proxy stalwart:8080
      }
      @vpn remote_ip 10.8.0.0/24
      handle @vpn {
          reverse_proxy stalwart:8080
      }
      respond 404
  }

  autoconfig.${DOMAIN_NAME} {
      reverse_proxy stalwart:8080
  }

  files.${DOMAIN_NAME} {
      @admin path /web/admin* /api/v2/*
      handle @admin {
          import vpn_only
          reverse_proxy sftpgo:8080
      }
      reverse_proxy sftpgo:8080
  }

  rss.${DOMAIN_NAME} {
      reverse_proxy freshrss:80
  }

  links.${DOMAIN_NAME} {
      @admin path /admin*
      handle @admin {
          import vpn_only
          reverse_proxy linkding:9090
      }
      reverse_proxy linkding:9090
  }

  photos-api.${DOMAIN_NAME} {
      reverse_proxy ente-museum:8080
  }

  photos.${DOMAIN_NAME} {
      reverse_proxy ente-web:3000
  }

  albums.${DOMAIN_NAME} {
      reverse_proxy ente-web:3002
  }
  ```

### 4.4 Forgejo LTS & Secrets Repo Host (`forgejo.container`, `config/forgejo/app.ini.tmpl`)

- **Quadlet (`forgejo.container`):**
  - `Image=codeberg.org/forgejo/forgejo:15`
  - `Network=selfhosted.network`
  - `PublishPort=${PRIVATE_IP}:22:22/tcp` (binds strictly to the primary ENI private IP so it never collides with host `sshd` on `10.8.0.1:22`)
  - `AddCapability=CHOWN SETUID SETGID DAC_OVERRIDE NET_BIND_SERVICE`
  - `PodmanArgs=--memory=384m`
  - `EnvironmentFile=/etc/selfhost/secrets/forgejo.env`
  - `Volume=/srv/forgejo:/data`
- **Configuration (`app.ini` overrides via environment / template):**
  - `database.DB_TYPE = sqlite3`, `database.PATH = /data/gitea/forgejo.db`
  - `server.DOMAIN = git.${DOMAIN_NAME}`, `server.ROOT_URL = https://git.${DOMAIN_NAME}/`
  - `server.SSH_DOMAIN = git.${DOMAIN_NAME}`, `server.SSH_PORT = 22`, `server.SSH_LISTEN_PORT = 22`, `server.START_SSH_SERVER = true` (built-in Go SSH server, key-only auth)
  - `service.DISABLE_REGISTRATION = true`, `service.REQUIRE_SIGNIN_VIEW = true`
  - `mailer.ENABLED = true`, `mailer.PROTOCOL = smtp+starttls`, `mailer.SMTP_ADDR = stalwart`, `mailer.SMTP_PORT = 587`, `mailer.FROM = forgejo@${DOMAIN_NAME}`

### 4.5 ntfy Push & UnifiedPush Server (`ntfy.container`, `config/ntfy/server.yml.tmpl`)

- **Quadlet (`ntfy.container`):**
  - `Image=docker.io/binwiederhier/ntfy:v2.11`
  - `Network=selfhosted.network`
  - `Exec=serve`
  - `ReadOnly=true`, `PodmanArgs=--memory=48m`
  - `Volume=/etc/selfhost/config/ntfy/server.yml:/etc/ntfy/server.yml:ro`
  - `Volume=/srv/ntfy:/var/lib/ntfy`
- **Configuration (`config/ntfy/server.yml.tmpl`):**
  ```yaml
  base-url: "https://ntfy.${DOMAIN_NAME}"
  listen-http: ":80"
  behind-proxy: true
  cache-file: "/var/lib/ntfy/cache.db"
  auth-file: "/var/lib/ntfy/user.db"
  auth-default-access: "deny-all"
  auth-access:
    - "everyone:up*:write-only"
  enable-login: true
  enable-signup: false
  ```

### 4.6 Stalwart Mail, Calendar & Contacts (`stalwart.container`, `config/stalwart/config.toml.tmpl`)

- **Quadlet (`stalwart.container`):**
  - `Image=docker.io/stalwartlabs/stalwart:v0.11`
  - `Network=selfhosted.network`
  - `PublishPort=25:25/tcp`, `PublishPort=465:465/tcp`, `PublishPort=587:587/tcp`, `PublishPort=993:993/tcp`
  - `AddCapability=NET_BIND_SERVICE`, `PodmanArgs=--memory=384m`
  - `EnvironmentFile=/etc/selfhost/secrets/stalwart.env`
  - `Volume=/srv/stalwart:/opt/stalwart-mail`
- **Configuration Highlights (`config/stalwart/config.toml.tmpl`):**
  - **Storage:**
    - `store."rocksdb".type = "rocksdb"`, `path = "/opt/stalwart-mail/data"` (used for `data`, `fts`, `lookup`).
    - `store."s3".type = "s3"`, `bucket = "${DOMAIN_NAME}-mail-blobs"`, `region = "${AWS_REGION}"` (used for `blob` store per ADR-0009, authenticating via instance profile or scoped `stalwart-s3` credentials).
  - **ACME DNS-01 (ADR-0002):**
    - `acme."letsencrypt".provider = "route53"`, `domains = ["mail.${DOMAIN_NAME}"]`, `zone-id = "${HOSTED_ZONE_ID}"`.
  - **Outbound SES Relay:**
    - `queue.outbound.next-hop = "ses"`
    - `remote."ses".address = "email-smtp.${SES_REGION}.amazonaws.com"`, `port = 587`, `protocol = "smtp"`, `tls.implicit = false`, `auth.username = "%{env:SES_SMTP_USER}%"`, `auth.secret = "%{env:SES_SMTP_PASSWORD}%"`.
    - Outbound DKIM signing in Stalwart is disabled for messages relayed through SES so SES Easy DKIM signs without double-signing.

### 4.7 SFTPGo, FreshRSS, Linkding, and Syncthing

| Service | Quadlet File | Image | Bind / Network | Key Settings |
|---|---|---|---|---|
| **SFTPGo** | `sftpgo.container` | `docker.io/drakkan/sftpgo:v2.6` | `selfhosted.network` (`:8080`) | `SFTPGO_DEFAULT_ADMIN_USERNAME=admin`, SQLite `/srv/sftpgo/sftpgo.db`, default user filesystem pointed at S3 `<domain>-cloud-drive` in `us-west-2` with blank access key/secret (IMDSv2 instance profile), WebDAV enabled on `:8080/webdav`, `--memory=128m` |
| **FreshRSS** | `freshrss.container` | `docker.io/freshrss/freshrss:1.24` | `selfhosted.network` (`:80`) | `CRON_MIN=13,43`, SQLite `/srv/freshrss/data`, Google Reader API enabled, `--memory=128m` |
| **Linkding** | `linkding.container` | `docker.io/sissbruecker/linkding:1.36` | `selfhosted.network` (`:9090`) | `LD_DISABLE_BACKGROUND_TASKS=False`, SQLite `/srv/linkding/db.sqlite3`, `--memory=192m` |
| **Syncthing** | `syncthing.container` | `docker.io/syncthing/syncthing:1.28` | `PublishPort=10.8.0.1:8384:8384/tcp`, `PublishPort=10.8.0.1:22000:22000/tcp` | `Requires=wg-quick@wg0.service`, `After=wg-quick@wg0.service`, `STNOUPGRADE=1`, global discovery/relays/NAT-PMP disabled in `config.xml`, `--memory=192m` |

### 4.8 Ente Photos Stack (`postgres.container`, `ente-museum.container`, `ente-web.container`)

1. **`postgres.container`:**
   - `Image=docker.io/library/postgres:16-alpine`
   - `Network=selfhosted.network` (no host ports published)
   - `Environment=POSTGRES_USER=ente`, `POSTGRES_DB=ente_db`
   - `EnvironmentFile=/etc/selfhost/secrets/postgres.env`
   - `Volume=/srv/ente/postgres:/var/lib/postgresql/data`
   - `PodmanArgs=--memory=256m`
2. **`ente-museum.container`:**
   - `Image=ghcr.io/ente-io/server:latest` (pinned to tested digest/tag at Phase 4 deploy)
   - `Requires=postgres.service`, `After=postgres.service`
   - `Network=selfhosted.network` (`:8080`)
   - `Volume=/etc/selfhost/secrets/museum.yaml:/museum.yaml:ro`
   - `PodmanArgs=--memory=192m`
   - **`museum.yaml` (`config/ente/museum.yaml.tmpl`):**
     - `db`: `host: postgres`, `port: 5432`, `name: ente_db`, `user: ente`, `password: ${ENTE_DB_PASSWORD}`
     - `s3`: `are_local_buckets: false`, `use_path_style_urls: false`, `b2-eu-cen: { key: "${ENTE_S3_KEY}", secret: "${ENTE_S3_SECRET}", endpoint: "s3.${AWS_REGION}.amazonaws.com", region: "${AWS_REGION}", bucket: "${DOMAIN_NAME}-ente-photos" }` (tested first with empty `key`/`secret` for IMDSv2 per ADR-0003)
     - `apps.public-albums: "https://albums.${DOMAIN_NAME}"`
     - `smtp`: `host: stalwart`, `port: 587`, `username: ente@${DOMAIN_NAME}`, `password: "${ENTE_SMTP_PASSWORD}"`, `email: "photos@${DOMAIN_NAME}"`
     - `key.encryption`, `key.hash`, `jwt.secret` populated from SSM.
3. **`ente-web.container`:**
   - `Image=ghcr.io/ente-io/web:latest` (pinned to matching release)
   - `Requires=ente-museum.service`, `After=ente-museum.service`
   - `Network=selfhosted.network`
   - `Environment=NEXT_PUBLIC_ENTE_ENDPOINT=https://photos-api.${DOMAIN_NAME}`
   - `Environment=NEXT_PUBLIC_ENTE_ALBUMS_ENDPOINT=https://albums.${DOMAIN_NAME}`
   - `PodmanArgs=--memory=96m`

---

## 5. Backup, Recovery, and Operations Design

### 5.1 Nightly Backup Pipeline (`host/sbin/backup-to-s3.sh`)

Scheduled by `host/systemd/restic-backup.timer` (`OnCalendar=*-*-* 03:15:00 UTC`, `Persistent=true`):

```bash
#!/usr/bin/env bash
set -euo pipefail

source /etc/selfhost/host.env
source /etc/selfhost/secrets/ntfy-alert.env
export RESTIC_REPOSITORY="s3:https://s3.${AWS_REGION}.amazonaws.com/${DOMAIN_NAME}-ec2-backups"
export RESTIC_PASSWORD_FILE="/etc/selfhost/secrets/restic.password"

DUMP_DIR="/srv/_dumps"
mkdir -p "${DUMP_DIR}"

notify_ntfy() {
  local priority="$1"
  local title="$2"
  local msg="$3"
  curl -fsS -H "Authorization: Bearer ${NTFY_TOKEN}" \
       -H "Title: ${title}" -H "Priority: ${priority}" \
       -d "${msg}" "http://127.0.0.1/alerts" || true
}

trap 'notify_ntfy "high" "Backup Failed" "backup-to-s3.sh failed on ${DOMAIN_NAME}"' ERR

# 1. Initialize restic repository if first run
if ! restic snapshots >/dev/null 2>&1; then
  restic init
fi

# 2. Consistent SQLite dumps
for db_pair in \
  "forgejo:/srv/forgejo/gitea/forgejo.db" \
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

if [[ -d /srv/freshrss ]]; then
  find /srv/freshrss -name "*.sqlite" -o -name "*.db" | while read -r fdb; do
    rel="$( echo "${fdb}" | tr '/' '_' )"
    sqlite3 "${fdb}" ".backup '${DUMP_DIR}/freshrss_${rel}'"
  done
fi

# 3. Postgres dump (Ente)
if podman container exists postgres; then
  podman exec postgres pg_dumpall -U ente | zstd -q -f -o "${DUMP_DIR}/ente-postgres.sql.zst"
fi

# 4. Stalwart RocksDB consistent snapshot
if systemctl is-active --quiet stalwart.service; then
  systemctl stop stalwart.service
  tar -C /srv/stalwart -cf - data | zstd -q -f -o "${DUMP_DIR}/stalwart-data.tar.zst"
  systemctl start stalwart.service
fi

sync

# 5. Restic snapshot and retention
restic backup /srv /etc/wireguard /etc/containers/systemd /etc/selfhost \
  --exclude-file=/etc/restic/excludes \
  --tag automated

restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune

# 6. Weekly 5% data integrity check on Sundays
if [[ "$(date -u +%u)" == "7" ]]; then
  restic check --read-data-subset=5%
fi

# 7. Publish CloudWatch heartbeat and low-priority ntfy summary
aws cloudwatch put-metric-data \
  --region "${AWS_REGION}" \
  --namespace "SelfHost" \
  --metric-name "BackupSuccess" \
  --value 1

notify_ntfy "low" "Backup Succeeded" "Nightly restic snapshot completed for ${DOMAIN_NAME}"
```

`/etc/restic/excludes` excludes live database files (`/srv/forgejo/gitea/forgejo.db*`, `/srv/ntfy/*.db*`, `/srv/sftpgo/*.db*`, `/srv/linkding/*.sqlite3*`, `/srv/freshrss/**/*.sqlite*`, `/srv/ente/postgres/*`, `/srv/stalwart/data/*`, and `/etc/selfhost/secrets/*`) because their application-consistent dumps live in `/srv/_dumps` and secrets live in SSM.

### 5.2 Health and Maintenance Systemd Units (`host/systemd/`)

1. **`notify-ntfy@.service`:**
   - Triggered by `OnFailure=notify-ntfy@%n.service` on any Quadlet or maintenance unit.
   - Posts high-priority unit failure status (`systemctl status %i --lines=10`) to ntfy `/alerts`.
2. **`disk-check.{service,timer}`:**
   - Runs every 6 hours. Checks `df --output=pcent / /srv`. If usage exceeds `75%`, posts a high-priority warning to ntfy `/alerts` and publishes `SelfHost/DiskUsagePercent` to CloudWatch.
3. **`cert-check.{service,timer}`:**
   - Runs daily. Probes TLS certificates on `127.0.0.1:443` (with ` SNI` for each web hostname) and `127.0.0.1:993` (`mail.<domain>`) using `openssl s_client` and `openssl x509 -checkend 1209600` (14 days). Alerts ntfy `/alerts` if any certificate expires within 14 days.
4. **`podman-prune.{service,timer}`:**
   - Runs weekly (`Sun 05:00 UTC`): executes `podman image prune -af` to reclaim unused layers on the 20 GB root volume.

### 5.3 Operator Scripts (`scripts/`)

1. **`scripts/gen-wireguard.sh`:**
   - Idempotently generates WireGuard keypairs (`wg genkey | tee ... | wg pubkey`) for `server`, `phone` (`10.8.0.2`), `desktop` (`10.8.0.3`), and `spare` (`10.8.0.4`) into a local gitignored `.secrets/wireguard/` staging directory and renders ready-to-import client profiles:
     - `clients/desktop/wg-split.conf` (`AllowedIPs = 10.8.0.0/24`, `DNS = 10.8.0.1`)
     - `clients/desktop/wg-full.conf` (`AllowedIPs = 0.0.0.0/0`, `DNS = 10.8.0.1`)
     - `clients/mobile/wg-phone.conf` (`AllowedIPs = 0.0.0.0/0`, `DNS = 10.8.0.1`)
     - `clients/spare/wg-spare.conf` (`AllowedIPs = 10.8.0.0/24`, `DNS = 10.8.0.1`)
2. **`scripts/seed-secrets.sh`:**
   - Generates random high-entropy secrets (`openssl rand`) for restic, Forgejo, ntfy, Stalwart, SFTPGo, and Ente if not already present in SSM Parameter Store, and uploads both generated secrets and WireGuard keys to `/selfhost/*` as `SecureString` parameters (`--no-overwrite` by default; `--force` to rotate).
   - Prints the restic repository password clearly and prompts the operator to confirm it has been saved in the Git-synced secret manager and offline escrow.
3. **`scripts/verify.sh`:**
   - Automates end-to-end verification against `cdk/config.json`:
     - Public DNS resolution (`A`, `MX`, `SPF`, `DMARC`, `DKIM`, `SRV`) against `1.1.1.1`.
     - Split-horizon DNS resolution (`10.8.0.1` answer for all 9 hostnames) against `10.8.0.1`.
     - External TCP/UDP port scan assertion (`nmap` verifying only ports `22, 25, 80, 443, 465, 587, 993/tcp` and `51820/udp` are open on the EIP).
     - Off-VPN vs On-VPN HTTP status assertions on admin endpoints (`/admin`, `/-/admin`, `/web/admin`, `/api/v2/`).
     - TLS certificate validity (> 14 days remaining) across all web and mail ports.
     - Backup heartbeat metric presence in CloudWatch (`SelfHost/BackupSuccess`).
