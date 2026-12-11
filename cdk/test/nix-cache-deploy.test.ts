import { Match, Template } from 'aws-cdk-lib/assertions';
import {
  buildSelfhostSwitchScript,
  SELFHOST_SWITCH_DOCUMENT_NAME,
  SELFHOST_TARGET_TAG_KEY,
  SELFHOST_TARGET_TAG_VALUE,
} from '../lib/constructs/deploy';
import { loadConfig, SelfhostConfig, SSM_DEPLOY_SYSTEM_PATH_PARAM } from '../lib/props';
import { SelfhostStack } from '../lib/selfhost-stack';
import { createTestApp } from './test-helpers';

function synthMainTemplate(overrides: Partial<SelfhostConfig> = {}): Template {
  const app = createTestApp();
  const base = loadConfig('config.example.json');
  const config: SelfhostConfig = { ...base, ...overrides };
  const stack = new SelfhostStack(app, 'VixygreyServerStack', {
    env: { account: config.accountId, region: config.awsRegion },
    config,
  });
  return Template.fromStack(stack);
}

describe('NixCacheConstruct and DeployConstruct', () => {
  const template = synthMainTemplate();

  test('NixCacheConstruct provisions private SSE-S3 bucket with enforceSSL and 90-day closure expiry', () => {
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: 'vg-000000-nix-cache',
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
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            Match.objectLike({
              Id: 'expire-stale-closures',
              Status: 'Enabled',
              ExpirationInDays: 90,
            }),
            Match.objectLike({
              Id: 'abort-incomplete-multipart',
              Status: 'Enabled',
              AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
            }),
          ]),
        },
      },
    });
  });

  test('DeployConstruct provisions GitHub OIDC provider by default and supports importing an existing ARN', () => {
    template.resourceCountIs('Custom::AWSCDKOpenIdConnectProvider', 1);

    const importedTemplate = synthMainTemplate({
      existingGithubOidcProviderArn:
        'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com',
    });
    importedTemplate.resourceCountIs('Custom::AWSCDKOpenIdConnectProvider', 0);
  });

  test('CI deploy OIDC role is strictly locked to main branch and scoped to nix-cache, /deploy/*, and Selfhost-Switch on selfhost=server', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'VixygreyServer-GithubNixDeploy-Role',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Effect: 'Allow',
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:vixygrey/vixygrey-server-setup:ref:refs/heads/main',
              },
            },
          }),
        ],
      },
    });

    template.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: Match.stringLikeRegexp('^DeployGithubNixDeployRole') }],
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'WriteDeploySystemPathParam',
            Effect: 'Allow',
            Action: ['ssm:GetParameter', 'ssm:PutParameter'],
            Resource: 'arn:aws:ssm:us-west-2:123456789012:parameter/vixygrey-server/deploy/*',
          }),
          Match.objectLike({
            Sid: 'SendSelfhostSwitchDocument',
            Effect: 'Allow',
            Action: 'ssm:SendCommand',
            Resource: `arn:aws:ssm:us-west-2:123456789012:document/${SELFHOST_SWITCH_DOCUMENT_NAME}`,
          }),
          Match.objectLike({
            Sid: 'SendSelfhostSwitchTaggedInstance',
            Effect: 'Allow',
            Action: 'ssm:SendCommand',
            Resource: 'arn:aws:ec2:us-west-2:123456789012:instance/*',
            Condition: {
              StringEquals: {
                [`ssm:resourceTag/${SELFHOST_TARGET_TAG_KEY}`]: SELFHOST_TARGET_TAG_VALUE,
              },
            },
          }),
        ]),
      },
    });
  });

  test('Selfhost-Switch SSM document supports switch, generation N-1 rollback, kernel-diff 05:30 UTC reboot, and loopback ntfy alerts', () => {
    template.hasResourceProperties('AWS::SSM::Document', {
      Name: SELFHOST_SWITCH_DOCUMENT_NAME,
      DocumentType: 'Command',
      DocumentFormat: 'YAML',
      Content: Match.objectLike({
        schemaVersion: '2.2',
        parameters: Match.objectLike({
          Action: Match.objectLike({
            default: 'switch',
            allowedValues: ['switch', 'rollback'],
          }),
        }),
      }),
    });

    const script = buildSelfhostSwitchScript('vg-000000', 'us-west-2', SSM_DEPLOY_SYSTEM_PATH_PARAM);
    expect(script).toContain('s3://vg-000000-nix-cache?region=us-west-2');
    expect(script).toContain('nix-store --realise');
    expect(script).toContain('nix-env -p /nix/var/nix/profiles/system --rollback');
    expect(script).toContain('switch-to-configuration');
    expect(script).toContain('/run/booted-system/kernel');
    expect(script).toContain('/run/current-system/kernel');
    expect(script).toContain('05:30:00 UTC');
    expect(script).toContain('http://127.0.0.1:2586/alerts');
    expect(script).toContain('trap on_exit EXIT');
  });

  test('Manual AMI build OIDC role is locked to ami.yml on main alongside vmimport service role and 7-day staging bucket', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'vg-000000-ami-import',
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            Id: 'expire-ami-staging-images',
            Status: 'Enabled',
            ExpirationInDays: 7,
          }),
        ]),
      },
    });

    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'vmimport',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Effect: 'Allow',
            Principal: { Service: 'vmie.amazonaws.com' },
            Condition: {
              StringEquals: { 'sts:ExternalId': 'vmimport' },
            },
          }),
        ],
      },
    });

    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'VixygreyServer-GithubAmiBuild-Role',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Effect: 'Allow',
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:vixygrey/vixygrey-server-setup:ref:refs/heads/main',
                'token.actions.githubusercontent.com:job_workflow_ref':
                  'vixygrey/vixygrey-server-setup/.github/workflows/ami.yml@refs/heads/main',
              },
            },
          }),
        ],
      },
    });
  });
});
