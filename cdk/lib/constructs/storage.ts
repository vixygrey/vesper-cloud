import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { PROJECT_NAME, SelfhostConfig } from '../props';

export const ARCHIVE_OBJECT_LOCK_DAYS = 365;

export interface StorageConstructProps {
  readonly config: SelfhostConfig;
}

/**
 * Primary region (us-west-2) S3 buckets (ADR-0012, ADR-0019, ADR-0021):
 * - Server-accessed (3 buckets only -> `primaryBuckets`):
 *   - `${bucketPrefix}-ente-photos` (API-only, zero web CORS, CRR to us-east-2)
 *   - `${bucketPrefix}-mail-blobs`
 *   - `${bucketPrefix}-ec2-backups`
 * - Client-only encrypted (ZERO EC2 access):
 *   - `${bucketPrefix}-drive` (day-0 INTELLIGENT_TIERING, CRR to us-east-2 as INTELLIGENT_TIERING, zero CORS)
 *   - `${bucketPrefix}-archive` (S3 Object Lock GOVERNANCE 365d at creation, DEEP_ARCHIVE writes)
 */
export class StorageConstruct extends Construct {
  public readonly entePhotosBucket: s3.Bucket;
  public readonly mailBlobsBucket: s3.Bucket;
  public readonly backupsBucket: s3.Bucket;
  public readonly driveBucket: s3.Bucket;
  public readonly archiveBucket: s3.Bucket;
  /** Strictly the 3 server-accessed buckets granted to EC2-VixygreyServer-Role. */
  public readonly primaryBuckets: readonly s3.Bucket[];
  public readonly replicationRole: iam.Role;
  public readonly photoReplicaBucketArn: string;
  public readonly driveReplicaBucketArn: string;

  constructor(scope: Construct, id: string, props: StorageConstructProps) {
    super(scope, id);

    const { bucketPrefix } = props.config;
    this.photoReplicaBucketArn = `arn:aws:s3:::${bucketPrefix}-ente-photos-replica`;
    this.driveReplicaBucketArn = `arn:aws:s3:::${bucketPrefix}-drive-replica`;

    // 1-3. Server-accessed buckets (Ente API-only: web apps and S3 web CORS removed per ADR-0021)
    this.entePhotosBucket = this.createStandardVersionedBucket(
      'EntePhotosBucket',
      `${bucketPrefix}-ente-photos`,
    );
    this.mailBlobsBucket = this.createStandardVersionedBucket(
      'MailBlobsBucket',
      `${bucketPrefix}-mail-blobs`,
    );
    this.backupsBucket = this.createStandardVersionedBucket(
      'BackupsBucket',
      `${bucketPrefix}-ec2-backups`,
    );

    this.primaryBuckets = [this.entePhotosBucket, this.mailBlobsBucket, this.backupsBucket];

    // 4. Client-side encrypted rclone drive bucket (day-0 Intelligent-Tiering + CRR to us-east-2, zero EC2 access)
    this.driveBucket = new s3.Bucket(this, 'DriveBucket', {
      bucketName: `${bucketPrefix}-drive`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: 'TransitionToIntelligentTieringDay0',
          enabled: true,
          transitions: [
            {
              storageClass: s3.StorageClass.INTELLIGENT_TIERING,
              transitionAfter: cdk.Duration.days(0),
            },
          ],
        },
        {
          id: 'ExpireNoncurrentVersions30Days',
          enabled: true,
          noncurrentVersionExpiration: cdk.Duration.days(30),
        },
        {
          id: 'AbortIncompleteMultipartUploads7Days',
          enabled: true,
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
        },
      ],
    });

    // 5. Client-side encrypted cold archive bucket (S3 Object Lock GOVERNANCE 365d enabled at creation, zero EC2 access)
    this.archiveBucket = new s3.Bucket(this, 'ArchiveBucket', {
      bucketName: `${bucketPrefix}-archive`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      objectLockEnabled: true,
      objectLockDefaultRetention: s3.ObjectLockRetention.governance(
        cdk.Duration.days(ARCHIVE_OBJECT_LOCK_DAYS),
      ),
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: 'ExpireNoncurrentVersionsAfterRetention',
          enabled: true,
          noncurrentVersionExpiration: cdk.Duration.days(ARCHIVE_OBJECT_LOCK_DAYS + 1),
        },
        {
          id: 'AbortIncompleteMultipartUploads7Days',
          enabled: true,
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
        },
      ],
    });

    // S3-owned service role for cross-region replication of ente-photos and drive (no delete markers)
    this.replicationRole = new iam.Role(this, 'CrossRegionReplicationRole', {
      roleName: `${PROJECT_NAME}-crr-role`,
      assumedBy: new iam.ServicePrincipal('s3.amazonaws.com'),
      description:
        'S3 service role replicating encrypted Ente photos and rclone drive to replicaRegion without delete markers',
    });

    this.replicationRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSourceReplicationMetadata',
        effect: iam.Effect.ALLOW,
        actions: ['s3:GetReplicationConfiguration', 's3:ListBucket'],
        resources: [this.entePhotosBucket.bucketArn, this.driveBucket.bucketArn],
      }),
    );

    this.replicationRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSourceObjectVersions',
        effect: iam.Effect.ALLOW,
        actions: [
          's3:GetObjectVersionForReplication',
          's3:GetObjectVersionAcl',
          's3:GetObjectVersionTagging',
        ],
        resources: [`${this.entePhotosBucket.bucketArn}/*`, `${this.driveBucket.bucketArn}/*`],
      }),
    );

    // Explicitly excludes s3:ReplicateDelete so primary deletions never propagate to replicas
    this.replicationRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteReplicaObjectsWithoutDeletes',
        effect: iam.Effect.ALLOW,
        actions: [
          's3:ReplicateObject',
          's3:ReplicateTags',
          's3:ObjectOwnerOverrideToBucketOwner',
        ],
        resources: [`${this.photoReplicaBucketArn}/*`, `${this.driveReplicaBucketArn}/*`],
      }),
    );

    const cfnEnteBucket = this.entePhotosBucket.node.defaultChild as s3.CfnBucket;
    cfnEnteBucket.replicationConfiguration = {
      role: this.replicationRole.roleArn,
      rules: [
        {
          id: 'ReplicatePhotosToReplicaRegion',
          priority: 1,
          status: 'Enabled',
          filter: { prefix: '' },
          deleteMarkerReplication: { status: 'Disabled' },
          destination: {
            bucket: this.photoReplicaBucketArn,
          },
        },
      ],
    };

    const cfnDriveBucket = this.driveBucket.node.defaultChild as s3.CfnBucket;
    cfnDriveBucket.replicationConfiguration = {
      role: this.replicationRole.roleArn,
      rules: [
        {
          id: 'ReplicateDriveToReplicaRegion',
          priority: 1,
          status: 'Enabled',
          filter: { prefix: '' },
          deleteMarkerReplication: { status: 'Disabled' },
          destination: {
            bucket: this.driveReplicaBucketArn,
            storageClass: 'INTELLIGENT_TIERING',
          },
        },
      ],
    };
  }

  private createStandardVersionedBucket(id: string, bucketName: string): s3.Bucket {
    return new s3.Bucket(this, id, {
      bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: 'ExpireNoncurrentVersions30Days',
          enabled: true,
          noncurrentVersionExpiration: cdk.Duration.days(30),
        },
        {
          id: 'AbortIncompleteMultipartUploads7Days',
          enabled: true,
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
        },
      ],
    });
  }
}
