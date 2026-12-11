import { Match, Template } from 'aws-cdk-lib/assertions';
import {
  DATA_VOLUME_SIZE_GIB,
  ROOT_DEVICE_NAME,
  ROOT_VOLUME_SIZE_GIB,
} from '../lib/constructs/compute';
import { SELFHOST_TARGET_TAG_KEY, SELFHOST_TARGET_TAG_VALUE } from '../lib/constructs/deploy';
import { HOST_NAME, loadConfig, PROJECT_NAME } from '../lib/props';
import { SelfhostStack } from '../lib/selfhost-stack';
import { createTestApp } from './test-helpers';

function synthMainTemplate(): Template {
  const app = createTestApp();
  const config = loadConfig('config.example.json');
  const stack = new SelfhostStack(app, 'VixygreyServerStack', {
    env: { account: config.accountId, region: config.awsRegion },
    config,
  });
  return Template.fromStack(stack);
}

describe('ComputeConstruct', () => {
  const template = synthMainTemplate();

  test('provisions t4g.medium LaunchTemplate with custom NixOS AMI, empty UserData, IMDSv2 hop limit 1, unlimited credits, and encrypted 30 GB gp3 root', () => {
    const config = loadConfig('config.example.json');

    template.resourceCountIs('AWS::EC2::LaunchTemplate', 1);
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateName: 'vixygrey-server-lt',
      LaunchTemplateData: {
        ImageId: config.amiId,
        InstanceType: 't4g.medium',
        CreditSpecification: { CpuCredits: 'unlimited' },
        Monitoring: { Enabled: false },
        MetadataOptions: {
          HttpTokens: 'required',
          HttpPutResponseHopLimit: 1,
          InstanceMetadataTags: 'disabled',
        },
        BlockDeviceMappings: [
          {
            DeviceName: ROOT_DEVICE_NAME,
            Ebs: {
              VolumeSize: ROOT_VOLUME_SIZE_GIB,
              VolumeType: 'gp3',
              Encrypted: true,
              DeleteOnTermination: true,
            },
          },
        ],
      },
    });

    // Zero UserData loader and zero Ubuntu SSM AMI parameter
    const ltResources = Object.values(template.findResources('AWS::EC2::LaunchTemplate'));
    expect(ltResources[0].Properties.LaunchTemplateData.UserData).toBeUndefined();
    const params = (template.toJSON().Parameters ?? {}) as Record<string, { Default?: string }>;
    const ubuntuParam = Object.values(params).find((p) => p.Default?.includes('canonical/ubuntu'));
    expect(ubuntuParam).toBeUndefined();
  });

  test('attaches standalone retained 40 GB encrypted gp3 /srv volume tagged yozakura-srv and associates retained Elastic IP', () => {
    template.resourceCountIs('AWS::EC2::Volume', 1);
    template.hasResource('AWS::EC2::Volume', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        Size: DATA_VOLUME_SIZE_GIB,
        VolumeType: 'gp3',
        Encrypted: true,
        Tags: Match.arrayWith([
          { Key: 'DlmSnapshot', Value: 'daily' },
          { Key: 'Name', Value: `${HOST_NAME}-srv` },
        ]),
      },
    });

    template.resourceCountIs('AWS::EC2::VolumeAttachment', 1);
    template.hasResourceProperties('AWS::EC2::VolumeAttachment', {
      Device: '/dev/sdf',
    });

    template.resourceCountIs('AWS::EC2::EIPAssociation', 1);
  });

  test('EC2 instance sets Name=yozakura, Project=vixygrey-server, and selfhost=server target tag', () => {
    template.hasResourceProperties('AWS::EC2::Instance', {
      Tags: Match.arrayWith([
        { Key: 'Name', Value: HOST_NAME },
        { Key: 'Project', Value: PROJECT_NAME },
        { Key: SELFHOST_TARGET_TAG_KEY, Value: SELFHOST_TARGET_TAG_VALUE },
      ]),
    });
  });

  test('EC2-VixygreyServer-Role has explicit S3 version-purge Deny, Nix cache read-only, isolated /secrets SSM grant, Route 53 ACME DNS-01, zero Bedrock, and zero replica bucket access', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'EC2-VixygreyServer-Role',
      ManagedPolicyArns: [
        {
          'Fn::Join': [
            '',
            ['arn:', { Ref: 'AWS::Partition' }, ':iam::aws:policy/AmazonSSMManagedInstanceCore'],
          ],
        },
      ],
    });

    const policies = template.findResources('AWS::IAM::Policy', {
      Properties: {
        Roles: [{ Ref: Match.stringLikeRegexp('^ComputeInstanceRole') }],
      },
    });
    const rolePolicies = Object.values(policies);
    expect(rolePolicies.length).toBeGreaterThanOrEqual(1);
    const policyJson = JSON.stringify(rolePolicies);

    template.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^ComputeInstanceRole') }],
      PolicyDocument: {
        Statement: Match.arrayWith([
          // Read-only Nix binary cache grant
          Match.objectLike({
            Sid: 'NixCacheReadObjects',
            Effect: 'Allow',
            Action: 's3:GetObject',
          }),
          Match.objectLike({
            Effect: 'Deny',
            Action: Match.arrayWith([
              's3:DeleteBucket',
              's3:DeleteObjectVersion',
              's3:PutBucketPolicy',
              's3:PutBucketVersioning',
              's3:PutLifecycleConfiguration',
            ]),
          }),
          // Dual-ARN SSM grant isolated strictly to /vixygrey-server/secrets
          Match.objectLike({
            Sid: 'ReadSelfhostRuntimeSecrets',
            Effect: 'Allow',
            Action: Match.arrayWith([
              'ssm:GetParameter',
              'ssm:GetParameters',
              'ssm:GetParametersByPath',
            ]),
            Resource: Match.arrayWith([
              'arn:aws:ssm:us-west-2:123456789012:parameter/vixygrey-server/secrets',
              'arn:aws:ssm:us-west-2:123456789012:parameter/vixygrey-server/secrets/*',
            ]),
          }),
          // Single-parameter read for Selfhost-Switch deploy path
          Match.objectLike({
            Sid: 'ReadSelfhostDeploySystemPath',
            Effect: 'Allow',
            Action: 'ssm:GetParameter',
            Resource:
              'arn:aws:ssm:us-west-2:123456789012:parameter/vixygrey-server/deploy/system-path',
          }),
          // Route 53 ACME DNS-01 restricted to _acme-challenge.* TXT
          Match.objectLike({
            Effect: 'Allow',
            Action: 'route53:ChangeResourceRecordSets',
            Condition: {
              'ForAllValues:StringLike': {
                'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['_acme-challenge.*'],
              },
              'ForAllValues:StringEquals': {
                'route53:ChangeResourceRecordSetsRecordTypes': ['TXT'],
              },
            },
          }),
          // CloudWatch custom metrics scoped to VixygreyServer namespace
          Match.objectLike({
            Effect: 'Allow',
            Action: 'cloudwatch:PutMetricData',
            Condition: {
              StringEquals: { 'cloudwatch:namespace': 'VixygreyServer' },
            },
          }),
          // Read-only weekly digest telemetry (Cost Explorer + CloudWatch, ADR-0021 §6.4)
          Match.objectLike({
            Sid: 'ReadDigestTelemetry',
            Effect: 'Allow',
            Action: [
              'ce:GetCostAndUsage',
              'ce:GetCostForecast',
              'cloudwatch:DescribeAlarms',
              'cloudwatch:GetMetricData',
            ],
            Resource: '*',
          }),
        ]),
      },
    });

    // Zero Bedrock, zero replica buckets, and zero client-only drive/archive access (ADR-0004, ADR-0012, ADR-0019)
    expect(policyJson.toLowerCase()).not.toContain('bedrock');
    expect(policyJson).not.toContain('ente-photos-replica');
    expect(policyJson).not.toContain('drive-replica');
    expect(policyJson).not.toContain('DriveBucket');
    expect(policyJson).not.toContain('ArchiveBucket');
  });
});
