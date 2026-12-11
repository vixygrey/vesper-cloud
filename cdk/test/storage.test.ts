import { Match, Template } from 'aws-cdk-lib/assertions';
import { loadConfig } from '../lib/props';
import { ReplicaStack } from '../lib/replica-stack';
import { SelfhostStack } from '../lib/selfhost-stack';
import { createTestApp } from './test-helpers';

function synthStacks(): { replicaTemplate: Template; mainTemplate: Template } {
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

  test('ReplicaStack provisions versioned, encrypted, retained photo replica bucket with 90-day noncurrent expiration', () => {
    replicaTemplate.resourceCountIs('AWS::S3::Bucket', 1);
    replicaTemplate.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: 'vg-000000-ente-photos-replica',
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

  test('StorageConstruct provisions all 4 primary buckets with dot-free prefix, encryption, versioning, SSL, and 30-day lifecycle', () => {
    // 4 primary storage buckets + nix-cache (NixCacheConstruct) + ami-import (DeployConstruct)
    mainTemplate.resourceCountIs('AWS::S3::Bucket', 6);
    mainTemplate.resourceCountIs('AWS::S3::BucketPolicy', 6);
    const expectedNames = [
      'vg-000000-cloud-drive',
      'vg-000000-ente-photos',
      'vg-000000-mail-blobs',
      'vg-000000-ec2-backups',
    ];

    for (const bucketName of expectedNames) {
      expect(bucketName).not.toContain('.');
      expect(bucketName).not.toContain('example');

      mainTemplate.hasResource('AWS::S3::Bucket', {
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

  test('configures CORS and cross-region replication without delete markers on ente-photos bucket', () => {
    mainTemplate.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'vg-000000-ente-photos',
      CorsConfiguration: {
        CorsRules: [
          {
            AllowedHeaders: ['*'],
            AllowedMethods: ['GET', 'PUT', 'POST', 'DELETE', 'HEAD'],
            AllowedOrigins: ['https://photos.example.com', 'https://albums.example.com'],
            ExposedHeaders: ['ETag'],
            MaxAge: 3000,
          },
        ],
      },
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

  test('creates an S3 service replication role that cannot replicate deletes', () => {
    mainTemplate.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'vixygrey-server-ente-photos-crr-role',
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
    expect(policyJson).not.toContain('s3:ReplicateDelete');
  });
});
