import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Match, Template } from 'aws-cdk-lib/assertions';
import {
  AWS_CLI_PGP_FINGERPRINT,
  CONSTANT_USER_DATA_SCRIPT,
  UBUNTU_2404_ARM64_AMI_SSM_PARAM,
} from '../lib/constructs/compute';
import { loadConfig } from '../lib/props';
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

  test('provisions t4g.medium LaunchTemplate with Ubuntu 24.04 ARM64 SSM AMI, IMDSv2 hop limit 2, unlimited credits, and encrypted 20 GB gp3 root', () => {
    template.resourceCountIs('AWS::EC2::LaunchTemplate', 1);
    template.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateName: 'vixygrey-server-lt',
      LaunchTemplateData: {
        InstanceType: 't4g.medium',
        CreditSpecification: { CpuCredits: 'unlimited' },
        Monitoring: { Enabled: false },
        MetadataOptions: {
          HttpTokens: 'required',
          HttpPutResponseHopLimit: 2,
        },
        BlockDeviceMappings: [
          {
            DeviceName: '/dev/sda1',
            Ebs: {
              VolumeSize: 20,
              VolumeType: 'gp3',
              Encrypted: true,
              DeleteOnTermination: true,
            },
          },
        ],
      },
    });

    // AMI comes from Canonical Ubuntu 24.04 ARM64 SSM parameter
    const params = template.toJSON().Parameters as Record<string, { Default?: string }>;
    const amiParam = Object.values(params).find(
      (p) => p.Default === UBUNTU_2404_ARM64_AMI_SSM_PARAM,
    );
    expect(amiParam).toBeDefined();
  });

  test('attaches standalone retained 40 GB encrypted gp3 /srv volume tagged for DLM and associates retained Elastic IP', () => {
    template.resourceCountIs('AWS::EC2::Volume', 1);
    template.hasResource('AWS::EC2::Volume', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        Size: 40,
        VolumeType: 'gp3',
        Encrypted: true,
        Tags: Match.arrayWith([
          { Key: 'DlmSnapshot', Value: 'daily' },
          { Key: 'Name', Value: 'vixygrey-server-srv' },
        ]),
      },
    });

    template.resourceCountIs('AWS::EC2::VolumeAttachment', 1);
    template.hasResourceProperties('AWS::EC2::VolumeAttachment', {
      Device: '/dev/sdf',
    });

    template.resourceCountIs('AWS::EC2::EIPAssociation', 1);
  });

  test('UserData is under 2 KB, verifies AWS CLI v2 PGP signature, and stays constant across host/ edits', () => {
    expect(Buffer.byteLength(CONSTANT_USER_DATA_SCRIPT, 'utf8')).toBeLessThan(2048);
    expect(CONSTANT_USER_DATA_SCRIPT).toContain(AWS_CLI_PGP_FINGERPRINT);
    expect(CONSTANT_USER_DATA_SCRIPT).toContain('gpg --batch --verify');
    expect(CONSTANT_USER_DATA_SCRIPT).toContain('/vixygrey-server/bundle/s3-uri');

    // Prove changing host/ bundle content changes ONLY the SSM bundle URI and never changes LaunchTemplate or EC2::Instance
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'vixygrey-bundle-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'vixygrey-bundle-b-'));
    try {
      fs.writeFileSync(path.join(dirA, 'bootstrap.sh'), '#!/usr/bin/env bash\necho v1\n');
      fs.writeFileSync(path.join(dirB, 'bootstrap.sh'), '#!/usr/bin/env bash\necho v2-edited\n');

      const config = loadConfig('config.example.json');
      const synthWithHostDir = (hostDirPath: string) => {
        const app = createTestApp();
        const stack = new SelfhostStack(app, 'VixygreyServerStack', {
          env: { account: config.accountId, region: config.awsRegion },
          config,
          hostDirPath,
        });
        return {
          tpl: Template.fromStack(stack),
          hash: stack.configBundle.asset.assetHash,
        };
      };

      const resA = synthWithHostDir(dirA);
      const resB = synthWithHostDir(dirB);
      expect(resA.hash).not.toBe(resB.hash);
      expect(resA.tpl.findResources('AWS::EC2::LaunchTemplate')).toEqual(
        resB.tpl.findResources('AWS::EC2::LaunchTemplate'),
      );
      expect(resA.tpl.findResources('AWS::EC2::Instance')).toEqual(
        resB.tpl.findResources('AWS::EC2::Instance'),
      );
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  test('EC2-VixygreyServer-Role has explicit S3 version-purge Deny, dual-ARN SSM grant, Route 53 ACME DNS-01, zero Bedrock, and zero replica bucket access', () => {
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

    // Explicit Deny on S3 version deletion and bucket tampering
    template.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^ComputeInstanceRole') }],
      PolicyDocument: {
        Statement: Match.arrayWith([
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
          // Dual-ARN SSM grant for GetParametersByPath --path /vixygrey-server
          Match.objectLike({
            Effect: 'Allow',
            Action: Match.arrayWith([
              'ssm:GetParameter',
              'ssm:GetParameters',
              'ssm:GetParametersByPath',
            ]),
            Resource: Match.arrayWith([
              'arn:aws:ssm:us-west-2:123456789012:parameter/vixygrey-server',
              'arn:aws:ssm:us-west-2:123456789012:parameter/vixygrey-server/*',
            ]),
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
        ]),
      },
    });

    // Zero Bedrock permissions (ADR-0004) and zero replica bucket access (ADR-0012)
    expect(policyJson.toLowerCase()).not.toContain('bedrock');
    expect(policyJson).not.toContain('ente-photos-replica');
  });
});
