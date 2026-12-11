import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { SelfhostConfig } from '../props';

export interface NixCacheConstructProps {
  readonly config: SelfhostConfig;
}

/**
 * Private S3 Nix binary cache storing CI-signed ARM64 NixOS system closures (ADR-0020).
 * Replaces the retired Ubuntu ConfigBundleConstruct S3 asset pipeline.
 */
export class NixCacheConstruct extends Construct {
  public readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: NixCacheConstructProps) {
    super(scope, id);

    const { config } = props;

    this.bucket = new s3.Bucket(this, 'NixCacheBucket', {
      bucketName: `${config.bucketPrefix}-nix-cache`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: false,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
      lifecycleRules: [
        {
          id: 'expire-stale-closures',
          enabled: true,
          expiration: cdk.Duration.days(90),
        },
        {
          id: 'abort-incomplete-multipart',
          enabled: true,
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
        },
      ],
    });
  }

  public grantCacheRead(grantee: iam.IGrantable): void {
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'NixCacheReadObjects',
        effect: iam.Effect.ALLOW,
        actions: ['s3:GetObject'],
        resources: [`${this.bucket.bucketArn}/*`],
      }),
    );
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'NixCacheListBucket',
        effect: iam.Effect.ALLOW,
        actions: ['s3:ListBucket', 's3:GetBucketLocation'],
        resources: [this.bucket.bucketArn],
      }),
    );
  }

  public grantCacheReadWrite(grantee: iam.IGrantable): void {
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'NixCacheReadWriteObjects',
        effect: iam.Effect.ALLOW,
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload'],
        resources: [`${this.bucket.bucketArn}/*`],
      }),
    );
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        sid: 'NixCacheListBucketRw',
        effect: iam.Effect.ALLOW,
        actions: ['s3:ListBucket', 's3:ListBucketMultipartUploads', 's3:GetBucketLocation'],
        resources: [this.bucket.bucketArn],
      }),
    );
  }
}
