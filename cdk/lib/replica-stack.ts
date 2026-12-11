import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { SelfhostConfig } from './props';

export interface ReplicaStackProps extends cdk.StackProps {
  readonly config: SelfhostConfig;
}

/**
 * Cross-region S3 disaster-recovery replica stack in `replicaRegion` (us-east-2).
 * Holds both encrypted photo and encrypted drive replicas with zero EC2 or device access (ADR-0012, ADR-0019).
 */
export class ReplicaStack extends cdk.Stack {
  public readonly photoReplicaBucket: s3.Bucket;
  public readonly photoReplicaBucketArn: string;
  public readonly driveReplicaBucket: s3.Bucket;
  public readonly driveReplicaBucketArn: string;

  constructor(scope: Construct, id: string, props: ReplicaStackProps) {
    super(scope, id, props);

    const photoReplicaName = `${props.config.bucketPrefix}-ente-photos-replica`;
    const driveReplicaName = `${props.config.bucketPrefix}-drive-replica`;

    this.photoReplicaBucket = this.createReplicaBucket('EntePhotosReplicaBucket', photoReplicaName);
    this.photoReplicaBucketArn = `arn:aws:s3:::${photoReplicaName}`;

    this.driveReplicaBucket = this.createReplicaBucket('DriveReplicaBucket', driveReplicaName);
    this.driveReplicaBucketArn = `arn:aws:s3:::${driveReplicaName}`;

    new cdk.CfnOutput(this, 'PhotoReplicaBucketName', {
      value: this.photoReplicaBucket.bucketName,
      description: 'Cross-region S3 replica bucket for Ente encrypted photos',
    });

    new cdk.CfnOutput(this, 'DriveReplicaBucketName', {
      value: this.driveReplicaBucket.bucketName,
      description: 'Cross-region S3 replica bucket for rclone crypt encrypted drive',
    });
  }

  private createReplicaBucket(id: string, bucketName: string): s3.Bucket {
    return new s3.Bucket(this, id, {
      bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [
        {
          id: 'ExpireNoncurrentVersions90Days',
          enabled: true,
          noncurrentVersionExpiration: cdk.Duration.days(90),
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
