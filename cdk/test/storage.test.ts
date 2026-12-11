import { Match, Template } from 'aws-cdk-lib/assertions';
import { ARCHIVE_OBJECT_LOCK_DAYS } from '../lib/constructs/storage';
import { loadConfig } from '../lib/props';
import { ReplicaStack } from '../lib/replica-stack';
import { SelfhostStack } from '../lib/selfhost-stack';
import { createTestApp } from './test-helpers';

function synthStacks() {
  const app = createTestApp();
  const config = loadConfig('config.example.json');
  const replicaStack = new ReplicaStack(app, 'VixygreyServerReplicaStack', {
    env: { account: config.accountId, region: config.replicaRegion },
    config,
  });
  const mainStack = new SelfhostStack(app, 'VixygreyServerStack', {
    env: { account: config.accountId, region: config.awsRegion },
    config,
  });
  mainStack.addStackDependency(replicaStack);

  return {
    replicaTemplate: Template.fromStack(replicaStack),
    mainTemplate: Template.fromStack(mainStack),
  };
}

describe('ReplicaStack and StorageConstruct', () => {
  const { replicaTemplate, mainTemplate } = synthStacks();

  test('ReplicaStack provisions versioned, encrypted, retained ente-photos-replica and drive-replica buckets in us-east-2', () => {
    replicaTemplate.resourceCountIs('AWS::S3::Bucket', 2);
    replicaTemplate.resourceCountIs('AWS::S3::BucketPolicy', 2);

    for (const bucketName of ['vg-000000-ente-photos-replica', 'vg-000000-drive-replica']) {
      replicaTemplate.hasResource('AWS::S3::Bucket', {
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
        Properties: {
          BucketName: bucketName,
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            BlockPublicPolicy: true,
            IgnorePublicAcls: true,
            RestrictPublicBuckets: true,
          },
          BucketEncryption: {
            ServerSideEncryptionConfiguration: [
              { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
            ],
          },
          VersioningConfiguration: { Status: 'Enabled' },
          LifecycleConfiguration: {
            Rules: Match.arrayWith([
              Match.objectLike({
                Status: 'Enabled',
                NoncurrentVersionExpiration: { NoncurrentDays: 90 },
              }),
              Match.objectLike({
                Status: 'Enabled',
                AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
              }),
            ]),
          },
        },
      });
    }

    replicaTemplate.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      },
    });
  });

  test('StorageConstruct provisions 3 server buckets + drive + archive (plus nix-cache and ami-import in main stack) with zero web CORS', () => {
    // 3 server buckets + drive + archive + nix-cache + ami-import = 7 S3 buckets in main stack
    mainTemplate.resourceCountIs('AWS::S3::Bucket', 7);
    mainTemplate.resourceCountIs('AWS::S3::BucketPolicy', 7);

    const serverBucketNames = [
      'vg-000000-ente-photos',
      'vg-000000-mail-blobs',
      'vg-000000-ec2-backups',
    ];

    for (const bucketName of serverBucketNames) {
      expect(bucketName).not.toContain('.');
      expect(bucketName).not.toContain('example');

      mainTemplate.hasResource('AWS::S3::Bucket', {
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
        Properties: {
          BucketName: bucketName,
          CorsConfiguration: Match.absent(),
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            BlockPublicPolicy: true,
            IgnorePublicAcls: true,
            RestrictPublicBuckets: true,
          },
          BucketEncryption: {
            ServerSideEncryptionConfiguration: [
              { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
            ],
          },
          VersioningConfiguration: { Status: 'Enabled' },
          LifecycleConfiguration: {
            Rules: Match.arrayWith([
              Match.objectLike({
                Status: 'Enabled',
                NoncurrentVersionExpiration: { NoncurrentDays: 30 },
              }),
              Match.objectLike({
                Status: 'Enabled',
                AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
              }),
            ]),
          },
        },
      });
    }

    // Backups bucket must NOT transition objects to Glacier or other storage classes
    mainTemplate.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'vg-000000-ec2-backups',
      LifecycleConfiguration: {
        Rules: [
          Match.objectLike({ Transitions: Match.absent() }),
          Match.objectLike({ Transitions: Match.absent() }),
        ],
      },
    });
  });

  test('configures ente-photos CRR without delete markers and zero web CORS', () => {
    mainTemplate.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'vg-000000-ente-photos',
      CorsConfiguration: Match.absent(),
      ReplicationConfiguration: {
        Rules: [
          {
            Id: 'ReplicatePhotosToReplicaRegion',
            Priority: 1,
            Status: 'Enabled',
            Filter: { Prefix: '' },
            DeleteMarkerReplication: { Status: 'Disabled' },
            Destination: {
              Bucket: 'arn:aws:s3:::vg-000000-ente-photos-replica',
            },
          },
        ],
      },
    });
  });

  test('configures client-encrypted drive bucket with day-0 INTELLIGENT_TIERING, CRR to drive-replica, and zero CORS', () => {
    mainTemplate.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: 'vg-000000-drive',
        CorsConfiguration: Match.absent(),
        VersioningConfiguration: { Status: 'Enabled' },
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            Match.objectLike({
              Id: 'TransitionToIntelligentTieringDay0',
              Status: 'Enabled',
              Transitions: [
                {
                  StorageClass: 'INTELLIGENT_TIERING',
                  TransitionInDays: 0,
                },
              ],
            }),
            Match.objectLike({
              Status: 'Enabled',
              NoncurrentVersionExpiration: { NoncurrentDays: 30 },
            }),
          ]),
        },
        ReplicationConfiguration: {
          Rules: [
            {
              Id: 'ReplicateDriveToReplicaRegion',
              Priority: 1,
              Status: 'Enabled',
              Filter: { Prefix: '' },
              DeleteMarkerReplication: { Status: 'Disabled' },
              Destination: {
                Bucket: 'arn:aws:s3:::vg-000000-drive-replica',
                StorageClass: 'INTELLIGENT_TIERING',
              },
            },
          ],
        },
      },
    });
  });

  test('configures client-encrypted archive bucket with S3 Object Lock GOVERNANCE 365 days at creation', () => {
    mainTemplate.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: 'vg-000000-archive',
        VersioningConfiguration: { Status: 'Enabled' },
        ObjectLockEnabled: true,
        ObjectLockConfiguration: {
          ObjectLockEnabled: 'Enabled',
          Rule: {
            DefaultRetention: {
              Mode: 'GOVERNANCE',
              Days: ARCHIVE_OBJECT_LOCK_DAYS,
            },
          },
        },
      },
    });
  });

  test('creates an S3 service replication role covering photos and drive that cannot replicate deletes', () => {
    mainTemplate.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'vixygrey-server-crr-role',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Effect: 'Allow',
            Action: 'sts:AssumeRole',
            Principal: { Service: 's3.amazonaws.com' },
          }),
        ],
      },
    });

    const policies = mainTemplate.findResources('AWS::IAM::Policy', {
      Properties: {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({ Sid: 'WriteReplicaObjectsWithoutDeletes' }),
          ]),
        },
      },
    });
    const matchedPolicies = Object.values(policies);
    expect(matchedPolicies).toHaveLength(1);
    const policyJson = JSON.stringify(matchedPolicies[0]);
    expect(policyJson).toContain('s3:ReplicateObject');
    expect(policyJson).toContain('ente-photos-replica');
    expect(policyJson).toContain('drive-replica');
    expect(policyJson).not.toContain('s3:ReplicateDelete');
  });
});
