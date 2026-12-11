import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { PROJECT_NAME, SelfhostConfig } from '../props';

export interface StorageConstructProps {
  readonly config: SelfhostConfig;
}

export class StorageConstruct extends Construct {
  public readonly cloudDriveBucket: s3.Bucket;
  public readonly entePhotosBucket: s3.Bucket;
  public readonly mailBlobsBucket: s3.Bucket;
  public readonly backupsBucket: s3.Bucket;
  public readonly primaryBuckets: readonly s3.Bucket[];
  public readonly replicationRole: iam.Role;
  public readonly photoReplicaBucketArn: string;

  constructor(scope: Construct, id: string, props: StorageConstructProps) {
    super(scope, id);

    const { bucketPrefix, domainName } = props.config;
    this.photoReplicaBucketArn = `arn:aws:s3:::${bucketPrefix}-ente-photos-replica`;

    this.cloudDriveBucket = this.createPrimaryBucket('CloudDriveBucket', `${bucketPrefix}-cloud-drive`);
    this.entePhotosBucket = this.createPrimaryBucket(
      'EntePhotosBucket',
      `${bucketPrefix}-ente-photos`,
      [
        {
          allowedMethods: [
            s3.HttpMethods.GET,
            s3.HttpMethods.PUT,
            s3.HttpMethods.POST,
            s3.HttpMethods.DELETE,
            s3.HttpMethods.HEAD,
          ],
          allowedOrigins: [`https://photos.${domainName}`, `https://albums.${domainName}`],
          allowedHeaders: ['*'],
          exposedHeaders: ['ETag'],
          maxAge: 3000,
        },
      ],
    );
    this.mailBlobsBucket = this.createPrimaryBucket('MailBlobsBucket', `${bucketPrefix}-mail-blobs`);
    this.backupsBucket = this.createPrimaryBucket('BackupsBucket', `${bucketPrefix}-ec2-backups`);

    this.primaryBuckets = [
      this.cloudDriveBucket,
      this.entePhotosBucket,
      this.mailBlobsBucket,
      this.backupsBucket,
    ];

    // S3-owned service role for cross-region photo replication (EC2 instance role has zero replica access)
    this.replicationRole = new iam.Role(this, 'EntePhotosReplicationRole', {
      roleName: `${PROJECT_NAME}-ente-photos-crr-role`,
      assumedBy: new iam.ServicePrincipal('s3.amazonaws.com'),
      description: 'S3 service role replicating encrypted Ente photos to replicaRegion without delete markers',
    });

    this.replicationRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSourceReplicationMetadata',
        effect: iam.Effect.ALLOW,
        actions: ['s3:GetReplicationConfiguration', 's3:ListBucket'],
        resources: [this.entePhotosBucket.bucketArn],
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
        resources: [`${this.entePhotosBucket.bucketArn}/*`],
      }),
    );

    // Explicitly excludes s3:ReplicateDelete so primary deletions never propagate to the replica
    this.replicationRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteReplicaObjectsWithoutDeletes',
        effect: iam.Effect.ALLOW,
        actions: [
          's3:ReplicateObject',
          's3:ReplicateTags',
          's3:ObjectOwnerOverrideToBucketOwner',
        ],
        resources: [`${this.photoReplicaBucketArn}/*`],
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
  }

  private createPrimaryBucket(id: string, bucketName: string, cors?: s3.CorsRule[]): s3.Bucket {
    return new s3.Bucket(this, id, {
      bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      cors,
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
