import * as sso from 'aws-cdk-lib/aws-sso';
import { Construct } from 'constructs';
import { SelfhostConfig } from '../props';

export interface SsoDeviceAccessConstructProps {
  readonly config: SelfhostConfig;
  readonly ssoInstanceArn: string;
}

export function buildBedrockInvokePolicyDocument(
  accountId: string,
  bedrockRegions: readonly string[],
): Record<string, unknown> {
  const resources: string[] = [];
  for (const region of bedrockRegions) {
    resources.push(
      `arn:aws:bedrock:${region}:${accountId}:inference-profile/*`,
      `arn:aws:bedrock:${region}:${accountId}:application-inference-profile/*`,
      `arn:aws:bedrock:${region}::foundation-model/*`,
    );
  }

  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'BedrockDesktopInvokeOnly',
        Effect: 'Allow',
        Action: [
          'bedrock:InvokeModel',
          'bedrock:InvokeModelWithResponseStream',
          'bedrock:Converse',
          'bedrock:ConverseStream',
        ],
        Resource: resources,
      },
    ],
  };
}

export function buildDriveSyncPolicyDocument(bucketPrefix: string): Record<string, unknown> {
  const bucketArn = `arn:aws:s3:::${bucketPrefix}-drive`;
  const objectArn = `${bucketArn}/*`;

  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'DriveSyncBucketList',
        Effect: 'Allow',
        Action: ['s3:ListBucket', 's3:ListBucketMultipartUploads'],
        Resource: bucketArn,
      },
      {
        Sid: 'DriveSyncObjectRw',
        Effect: 'Allow',
        Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload'],
        Resource: objectArn,
      },
      {
        Sid: 'DriveSyncDenyVersionPurgeAndBucketMutation',
        Effect: 'Deny',
        Action: [
          's3:DeleteObjectVersion',
          's3:PutBucket*',
          's3:PutLifecycleConfiguration',
          's3:PutBucketVersioning',
        ],
        Resource: [bucketArn, objectArn],
      },
    ],
  };
}

export function buildArchiveWritePolicyDocument(bucketPrefix: string): Record<string, unknown> {
  const bucketArn = `arn:aws:s3:::${bucketPrefix}-archive`;
  const objectArn = `${bucketArn}/*`;

  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'ArchiveWriteBucketList',
        Effect: 'Allow',
        Action: ['s3:ListBucket', 's3:ListBucketMultipartUploads'],
        Resource: bucketArn,
      },
      {
        Sid: 'ArchiveWriteObjectPutGetRestore',
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:GetObject', 's3:RestoreObject', 's3:AbortMultipartUpload'],
        Resource: objectArn,
      },
      {
        Sid: 'ArchiveWriteDenyDeletesAndObjectLockBypass',
        Effect: 'Deny',
        Action: [
          's3:DeleteObject*',
          's3:PutObjectRetention',
          's3:BypassGovernanceRetention',
          's3:PutBucket*',
        ],
        Resource: [bucketArn, objectArn],
      },
    ],
  };
}

/**
 * Least-privilege IAM Identity Center device permission sets (ADR-0004, ADR-0019, SDS §2.11):
 * - `BedrockInvoke`: desktop AI inference across configured Bedrock regions
 * - `DriveSync`: client-encrypted rclone bisync/mount/copy against `${bucketPrefix}-drive` only
 * - `ArchiveWrite`: desktop-only write/restore against Object-Locked `${bucketPrefix}-archive` only
 */
export class SsoDeviceAccessConstruct extends Construct {
  public readonly bedrockInvokePermissionSet: sso.CfnPermissionSet;
  public readonly driveSyncPermissionSet: sso.CfnPermissionSet;
  public readonly archiveWritePermissionSet: sso.CfnPermissionSet;

  constructor(scope: Construct, id: string, props: SsoDeviceAccessConstructProps) {
    super(scope, id);

    const { config, ssoInstanceArn } = props;

    this.bedrockInvokePermissionSet = new sso.CfnPermissionSet(
      this,
      'BedrockInvokePermissionSet',
      {
        name: 'BedrockInvoke',
        description: 'Least-privilege desktop Amazon Bedrock inference access (ADR-0004)',
        instanceArn: ssoInstanceArn,
        sessionDuration: 'PT8H',
        inlinePolicy: buildBedrockInvokePolicyDocument(config.accountId, config.bedrockRegions),
      },
    );

    this.driveSyncPermissionSet = new sso.CfnPermissionSet(this, 'DriveSyncPermissionSet', {
      name: 'DriveSync',
      description:
        'Least-privilege rclone crypt drive sync access (explicit version-purge deny, zero replica/archive access, ADR-0019)',
      instanceArn: ssoInstanceArn,
      sessionDuration: 'PT8H',
      inlinePolicy: buildDriveSyncPolicyDocument(config.bucketPrefix),
    });

    this.archiveWritePermissionSet = new sso.CfnPermissionSet(this, 'ArchiveWritePermissionSet', {
      name: 'ArchiveWrite',
      description:
        'Desktop-only cold archive write and Glacier restore access (explicit delete and Object Lock bypass deny, ADR-0019)',
      instanceArn: ssoInstanceArn,
      sessionDuration: 'PT4H',
      inlinePolicy: buildArchiveWritePolicyDocument(config.bucketPrefix),
    });
  }
}
