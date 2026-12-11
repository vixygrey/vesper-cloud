import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { SelfhostConfig } from './props';

export interface ReplicaStackProps extends cdk.StackProps {
  readonly config: SelfhostConfig;
}

export class ReplicaStack extends cdk.Stack {
  public readonly photoReplicaBucket: s3.Bucket;
  public readonly photoReplicaBucketArn: string;

  constructor(scope: Construct, id: string, props: ReplicaStackProps) {
    super(scope, id, props);

    const replicaBucketName = `${props.config.bucketPrefix}-ente-photos-replica`;

    this.photoReplicaBucket = new s3.Bucket(this, 'EntePhotosReplicaBucket', {
      bucketName: replicaBucketName,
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

    this.photoReplicaBucketArn = `arn:aws:s3:::${replicaBucketName}`;

    new cdk.CfnOutput(this, 'PhotoReplicaBucketName', {
      value: this.photoReplicaBucket.bucketName,
      description: 'Cross-region S3 replica bucket for Ente encrypted photos',
    });
  }
}
