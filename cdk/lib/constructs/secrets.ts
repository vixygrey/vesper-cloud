import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { PROJECT_NAME, SelfhostConfig, SSM_PREFIX } from '../props';

export const SSM_SECRET_PATHS = {
  wireguardServerPrivateKey: `${SSM_PREFIX}/wireguard/server_private_key`,
  wireguardServerPublicKey: `${SSM_PREFIX}/wireguard/server_public_key`,
  wireguardPeerPhonePubkey: `${SSM_PREFIX}/wireguard/peer_phone_pubkey`,
  wireguardPeerDesktopPubkey: `${SSM_PREFIX}/wireguard/peer_desktop_pubkey`,
  wireguardPeerSparePubkey: `${SSM_PREFIX}/wireguard/peer_spare_pubkey`,
  resticPassword: `${SSM_PREFIX}/restic/password`,
  forgejoSecretKey: `${SSM_PREFIX}/forgejo/secret_key`,
  forgejoInternalToken: `${SSM_PREFIX}/forgejo/internal_token`,
  forgejoAdminPassword: `${SSM_PREFIX}/forgejo/admin_password`,
  forgejoSmtpPassword: `${SSM_PREFIX}/forgejo/smtp_password`,
  ntfyAdminPasswordHash: `${SSM_PREFIX}/ntfy/admin_password_hash`,
  ntfyServerPasswordHash: `${SSM_PREFIX}/ntfy/server_password_hash`,
  ntfyServerToken: `${SSM_PREFIX}/ntfy/server_token`,
  stalwartAdminPassword: `${SSM_PREFIX}/stalwart/admin_password`,
  stalwartApiKey: `${SSM_PREFIX}/stalwart/api_key`,
  stalwartSesSmtpUser: `${SSM_PREFIX}/stalwart/ses_smtp_user`,
  stalwartSesSmtpPassword: `${SSM_PREFIX}/stalwart/ses_smtp_password`,
  stalwartS3AccessKey: `${SSM_PREFIX}/stalwart/s3_access_key`,
  stalwartS3SecretKey: `${SSM_PREFIX}/stalwart/s3_secret_key`,
  stalwartAcmeAccessKey: `${SSM_PREFIX}/stalwart/acme_access_key`,
  stalwartAcmeSecretKey: `${SSM_PREFIX}/stalwart/acme_secret_key`,
  sftpgoAdminPassword: `${SSM_PREFIX}/sftpgo/admin_password`,
  sftpgoSmtpPassword: `${SSM_PREFIX}/sftpgo/smtp_password`,
  freshrssAdminPassword: `${SSM_PREFIX}/freshrss/admin_password`,
  linkdingSuperuserPassword: `${SSM_PREFIX}/linkding/superuser_password`,
  syncthingGuiPasswordBcrypt: `${SSM_PREFIX}/syncthing/gui_password_bcrypt`,
  enteDbPassword: `${SSM_PREFIX}/ente/db_password`,
  enteKeyEncryption: `${SSM_PREFIX}/ente/key_encryption`,
  enteKeyHash: `${SSM_PREFIX}/ente/key_hash`,
  enteJwtSecret: `${SSM_PREFIX}/ente/jwt_secret`,
  enteSmtpPassword: `${SSM_PREFIX}/ente/smtp_password`,
  sshHostEd25519Key: `${SSM_PREFIX}/ssh/host_ed25519_key`,
} as const;

export const SSM_CONFIG_PATHS = {
  bundleS3Uri: `${SSM_PREFIX}/bundle/s3-uri`,
  bundleSha256: `${SSM_PREFIX}/bundle/sha256`,
  hostEnv: `${SSM_PREFIX}/config/host-env`,
} as const;

export interface SecretsConstructProps {
  readonly config: SelfhostConfig;
  readonly hostedZoneId: string;
  readonly entePhotosBucket: s3.IBucket;
  readonly mailBlobsBucket: s3.IBucket;
}

export function buildAcmeDns01Statements(hostedZoneId: string): iam.PolicyStatement[] {
  const zoneArn = `arn:aws:route53:::hostedzone/${hostedZoneId}`;
  return [
    new iam.PolicyStatement({
      sid: 'Route53AcmeTxtRecordUpdate',
      effect: iam.Effect.ALLOW,
      actions: ['route53:ChangeResourceRecordSets'],
      resources: [zoneArn],
      conditions: {
        'ForAllValues:StringLike': {
          'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['_acme-challenge.*'],
        },
        'ForAllValues:StringEquals': {
          'route53:ChangeResourceRecordSetsRecordTypes': ['TXT'],
        },
      },
    }),
    new iam.PolicyStatement({
      sid: 'Route53AcmeRecordInspection',
      effect: iam.Effect.ALLOW,
      actions: ['route53:ListResourceRecordSets'],
      resources: [zoneArn],
    }),
    new iam.PolicyStatement({
      sid: 'Route53AcmeChangeStatus',
      effect: iam.Effect.ALLOW,
      actions: ['route53:GetChange', 'route53:ListHostedZonesByName'],
      resources: ['*'],
    }),
  ];
}

function buildBucketScopedRwStatements(bucket: s3.IBucket, sidPrefix: string): iam.PolicyStatement[] {
  return [
    new iam.PolicyStatement({
      sid: `${sidPrefix}ObjectRw`,
      effect: iam.Effect.ALLOW,
      actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload'],
      resources: [`${bucket.bucketArn}/*`],
    }),
    new iam.PolicyStatement({
      sid: `${sidPrefix}BucketList`,
      effect: iam.Effect.ALLOW,
      actions: ['s3:ListBucket', 's3:ListBucketMultipartUploads', 's3:GetBucketLocation'],
      resources: [bucket.bucketArn],
    }),
    new iam.PolicyStatement({
      sid: `${sidPrefix}DenyVersionPurge`,
      effect: iam.Effect.DENY,
      actions: [
        's3:DeleteObjectVersion',
        's3:PutBucketVersioning',
        's3:PutLifecycleConfiguration',
        's3:PutBucketPolicy',
        's3:DeleteBucket',
      ],
      resources: [bucket.bucketArn, `${bucket.bucketArn}/*`],
    }),
  ];
}

export class SecretsConstruct extends Construct {
  public readonly sesSmtpUser: iam.User;
  public readonly enteS3User?: iam.User;
  public readonly stalwartS3User?: iam.User;
  public readonly stalwartAcmeUser?: iam.User;

  constructor(scope: Construct, id: string, props: SecretsConstructProps) {
    super(scope, id);

    const { config, hostedZoneId, entePhotosBucket, mailBlobsBucket } = props;

    // Access keys are created outside CloudFormation by scripts/seed-secrets.sh so secrets never enter CFN state.
    this.sesSmtpUser = new iam.User(this, 'SesSmtpRelayUser', {
      userName: `${PROJECT_NAME}-ses-smtp-relay`,
    });
    this.sesSmtpUser.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SesSendDomainMailOnly',
        effect: iam.Effect.ALLOW,
        actions: ['ses:SendRawEmail', 'ses:SendEmail'],
        resources: [
          `arn:aws:ses:${config.sesRegion}:${config.accountId}:identity/${config.domainName}`,
        ],
      }),
    );

    if (config.createEnteS3IamUser) {
      this.enteS3User = new iam.User(this, 'EnteS3FallbackUser', {
        userName: `${PROJECT_NAME}-ente-s3`,
      });
      for (const stmt of buildBucketScopedRwStatements(entePhotosBucket, 'EntePhotos')) {
        this.enteS3User.addToPolicy(stmt);
      }
    }

    if (config.createStalwartIamUsers) {
      this.stalwartS3User = new iam.User(this, 'StalwartS3FallbackUser', {
        userName: `${PROJECT_NAME}-stalwart-s3`,
      });
      for (const stmt of buildBucketScopedRwStatements(mailBlobsBucket, 'MailBlobs')) {
        this.stalwartS3User.addToPolicy(stmt);
      }

      this.stalwartAcmeUser = new iam.User(this, 'StalwartAcmeFallbackUser', {
        userName: `${PROJECT_NAME}-stalwart-acme`,
      });
      for (const stmt of buildAcmeDns01Statements(hostedZoneId)) {
        this.stalwartAcmeUser.addToPolicy(stmt);
      }
    }
  }
}
