import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import {
  PROJECT_NAME,
  SelfhostConfig,
  SSM_DEPLOY_SYSTEM_PATH_PARAM,
  SSM_SECRETS_PREFIX,
} from '../props';

export const SSM_SECRET_PATHS = {
  wireguardServerPrivateKey: `${SSM_SECRETS_PREFIX}/wireguard/server_private_key`,
  wireguardServerPublicKey: `${SSM_SECRETS_PREFIX}/wireguard/server_public_key`,
  wireguardPeerPhonePubkey: `${SSM_SECRETS_PREFIX}/wireguard/peer_phone_pubkey`,
  wireguardPeerDesktopPubkey: `${SSM_SECRETS_PREFIX}/wireguard/peer_desktop_pubkey`,
  wireguardPeerSparePubkey: `${SSM_SECRETS_PREFIX}/wireguard/peer_spare_pubkey`,
  sshHostEd25519Key: `${SSM_SECRETS_PREFIX}/ssh/host_ed25519_key`,
  sshAdminAuthorizedKeys: `${SSM_SECRETS_PREFIX}/ssh/admin_authorized_keys`,
  resticPassword: `${SSM_SECRETS_PREFIX}/restic/password`,
  softServeAdminSshPubkey: `${SSM_SECRETS_PREFIX}/soft-serve/admin_ssh_pubkey`,
  ntfyAdminPasswordHash: `${SSM_SECRETS_PREFIX}/ntfy/admin_password_hash`,
  ntfyServerPasswordHash: `${SSM_SECRETS_PREFIX}/ntfy/server_password_hash`,
  ntfyServerToken: `${SSM_SECRETS_PREFIX}/ntfy/server_token`,
  ntfyDesktopToken: `${SSM_SECRETS_PREFIX}/ntfy/desktop_token`,
  stalwartAdminPassword: `${SSM_SECRETS_PREFIX}/stalwart/admin_password`,
  stalwartApiKey: `${SSM_SECRETS_PREFIX}/stalwart/api_key`,
  stalwartSesSmtpUser: `${SSM_SECRETS_PREFIX}/stalwart/ses_smtp_user`,
  stalwartSesSmtpPassword: `${SSM_SECRETS_PREFIX}/stalwart/ses_smtp_password`,
  stalwartS3AccessKey: `${SSM_SECRETS_PREFIX}/stalwart/s3_access_key`,
  stalwartS3SecretKey: `${SSM_SECRETS_PREFIX}/stalwart/s3_secret_key`,
  stalwartAcmeAccessKey: `${SSM_SECRETS_PREFIX}/stalwart/acme_access_key`,
  stalwartAcmeSecretKey: `${SSM_SECRETS_PREFIX}/stalwart/acme_secret_key`,
  minifluxAdminCredentials: `${SSM_SECRETS_PREFIX}/miniflux/admin_credentials`,
  atuinDbPassword: `${SSM_SECRETS_PREFIX}/atuin/db_password`,
  enteDbPassword: `${SSM_SECRETS_PREFIX}/ente/db_password`,
  enteKeyEncryption: `${SSM_SECRETS_PREFIX}/ente/key_encryption`,
  enteKeyHash: `${SSM_SECRETS_PREFIX}/ente/key_hash`,
  enteJwtSecret: `${SSM_SECRETS_PREFIX}/ente/jwt_secret`,
  enteSmtpPassword: `${SSM_SECRETS_PREFIX}/ente/smtp_password`,
} as const;

export const SSM_CONFIG_PATHS = {
  deploySystemPath: SSM_DEPLOY_SYSTEM_PATH_PARAM,
} as const;

export interface SecretsConstructProps {
  readonly config: SelfhostConfig;
  readonly hostedZoneId: string;
  readonly entePhotosBucket: s3.IBucket;
  readonly mailBlobsBucket: s3.IBucket;
  readonly driveBucket: s3.IBucket;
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
  public readonly phoneDriveUser?: iam.User;

  constructor(scope: Construct, id: string, props: SecretsConstructProps) {
    super(scope, id);

    const { config, hostedZoneId, entePhotosBucket, mailBlobsBucket, driveBucket } = props;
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

    // Documented mobile fallback exception (ADR-0019): strictly scoped to DriveSync on driveBucket only.
    // Zero archive access, zero replica access, access key created outside CloudFormation & rotated every 90d.
    if (config.createPhoneDriveIamUser) {
      this.phoneDriveUser = new iam.User(this, 'PhoneDriveFallbackUser', {
        userName: `${PROJECT_NAME}-phone-drive`,
      });
      this.phoneDriveUser.addToPolicy(
        new iam.PolicyStatement({
          sid: 'PhoneDriveBucketList',
          effect: iam.Effect.ALLOW,
          actions: ['s3:ListBucket', 's3:ListBucketMultipartUploads'],
          resources: [driveBucket.bucketArn],
        }),
      );
      this.phoneDriveUser.addToPolicy(
        new iam.PolicyStatement({
          sid: 'PhoneDriveObjectRw',
          effect: iam.Effect.ALLOW,
          actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload'],
          resources: [`${driveBucket.bucketArn}/*`],
        }),
      );
      this.phoneDriveUser.addToPolicy(
        new iam.PolicyStatement({
          sid: 'PhoneDriveDenyVersionPurgeAndBucketMutation',
          effect: iam.Effect.DENY,
          actions: [
            's3:DeleteObjectVersion',
            's3:PutBucket*',
            's3:PutLifecycleConfiguration',
            's3:PutBucketVersioning',
          ],
          resources: [driveBucket.bucketArn, `${driveBucket.bucketArn}/*`],
        }),
      );
    }
  }
}
