import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildDeterministicHostZip } from '../lib/constructs/config-bundle';
import { SSM_CONFIG_PATHS } from '../lib/constructs/secrets';
import { loadConfig, SelfhostConfig } from '../lib/props';
import { SelfhostStack } from '../lib/selfhost-stack';
import { createTestApp } from './test-helpers';

function synthWithOverrides(overrides: Partial<SelfhostConfig> = {}): Template {
  const app = createTestApp();
  const base = loadConfig('config.example.json');
  const config: SelfhostConfig = { ...base, ...overrides };
  const stack = new SelfhostStack(app, 'VixygreyServerStack', {
    env: { account: config.accountId, region: config.awsRegion },
    config,
  });
  return Template.fromStack(stack);
}

describe('SecretsConstruct, ConfigBundleConstruct, and DnsMailConstruct', () => {
  test('Phase 1 defaults create ses-smtp-relay IAM user only (no fallback users, no CFN access keys)', () => {
    const template = synthWithOverrides();

    template.resourceCountIs('AWS::IAM::User', 1);
    template.resourceCountIs('AWS::IAM::AccessKey', 0);

    template.hasResourceProperties('AWS::IAM::User', {
      UserName: 'vixygrey-server-ses-smtp-relay',
    });

    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Effect: 'Allow',
            Action: ['ses:SendEmail', 'ses:SendRawEmail'],
            Resource: 'arn:aws:ses:us-west-2:123456789012:identity/example.com',
          }),
        ],
      },
    });
  });

  test('optional fallback IAM users are created only when enabled and strictly scoped', () => {
    const template = synthWithOverrides({
      createEnteS3IamUser: true,
      createStalwartIamUsers: true,
    });

    template.resourceCountIs('AWS::IAM::User', 4);
    template.resourceCountIs('AWS::IAM::AccessKey', 0);
    template.hasResourceProperties('AWS::IAM::User', { UserName: 'vixygrey-server-ente-s3' });
    template.hasResourceProperties('AWS::IAM::User', { UserName: 'vixygrey-server-stalwart-s3' });
    template.hasResourceProperties('AWS::IAM::User', { UserName: 'vixygrey-server-stalwart-acme' });

    // Verify Route 53 ACME DNS-01 fallback user is condition-restricted to _acme-challenge.* TXT
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Allow',
            Action: 'route53:ChangeResourceRecordSets',
            Resource: 'arn:aws:route53:::hostedzone/Z00000000000000000000',
            Condition: {
              'ForAllValues:StringLike': {
                'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['_acme-challenge.*'],
              },
              'ForAllValues:StringEquals': {
                'route53:ChangeResourceRecordSetsRecordTypes': ['TXT'],
              },
            },
          }),
        ]),
      },
    });

    // Verify S3 fallback users explicitly deny version deletion
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Action: Match.arrayWith(['s3:DeleteBucket', 's3:DeleteObjectVersion']),
          }),
        ]),
      },
    });
  });

  test('ConfigBundleConstruct publishes /vixygrey-server/bundle/s3-uri, deterministic /vixygrey-server/bundle/sha256, and /vixygrey-server/config/host-env SSM parameters', () => {
    const app = createTestApp();
    const config = loadConfig('config.example.json');
    const stack = new SelfhostStack(app, 'VixygreyServerStack', {
      env: { account: config.accountId, region: config.awsRegion },
      config,
    });
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: SSM_CONFIG_PATHS.bundleS3Uri,
      Type: 'String',
      Value: Match.stringLikeRegexp('^s3://.+\\.zip$'),
    });

    const actualZipSha256 = crypto
      .createHash('sha256')
      .update(fs.readFileSync(stack.configBundle.bundleZipPath))
      .digest('hex');
    expect(stack.configBundle.bundleSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(stack.configBundle.bundleSha256).toBe(actualZipSha256);

    // Determinism check: packaging host/ twice yields byte-identical ZIP and SHA-256
    const hostDir = path.resolve(__dirname, '../../host');
    const first = buildDeterministicHostZip(hostDir);
    const second = buildDeterministicHostZip(hostDir);
    expect(first.sha256).toBe(second.sha256);
    expect(first.sha256).toBe(stack.configBundle.bundleSha256);
    expect(first.zipBuffer.equals(second.zipBuffer)).toBe(true);

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: SSM_CONFIG_PATHS.bundleSha256,
      Type: 'String',
      Value: stack.configBundle.bundleSha256,
    });

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: SSM_CONFIG_PATHS.hostEnv,
      Type: 'String',
      Value: {
        'Fn::Join': [
          '',
          [
            Match.stringLikeRegexp(
              'DOMAIN_NAME=example\\.com[\\s\\S]*BUCKET_PREFIX=vg-000000[\\s\\S]*HOSTED_ZONE_ID=Z00000000000000000000[\\s\\S]*SERVICE_HOSTNAMES=mail,git,files,photos,photos-api,albums,ntfy,rss,links,autoconfig[\\s\\S]*SRV_VOLUME_ID=$',
            ),
            { Ref: Match.stringLikeRegexp('^ComputeSrvDataVolume') },
            '\n',
          ],
        ],
      },
    });
  });

  test('Phase 1 DnsMailConstruct creates A records for all 10 serviceHostnames and defers mail DNS/SES until enabled', () => {
    const template = synthWithOverrides({ enableMailDnsRecords: false });

    const aRecords = template.findResources('AWS::Route53::RecordSet', {
      Properties: { Type: 'A' },
    });
    expect(Object.keys(aRecords)).toHaveLength(10);

    for (const label of [
      'mail',
      'git',
      'files',
      'photos',
      'photos-api',
      'albums',
      'ntfy',
      'rss',
      'links',
      'autoconfig',
    ]) {
      template.hasResourceProperties('AWS::Route53::RecordSet', {
        Name: `${label}.example.com.`,
        Type: 'A',
        TTL: '300',
      });
    }

    // No SES EmailIdentity or MX/SRV/DMARC records in Phase 1
    template.resourceCountIs('AWS::SES::EmailIdentity', 0);
    const mxRecords = template.findResources('AWS::Route53::RecordSet', {
      Properties: { Type: 'MX' },
    });
    expect(Object.keys(mxRecords)).toHaveLength(0);
  });

  test('Phase 2 DnsMailConstruct provisions MX, SPF, DMARC, 4 SRV records, and SES EmailIdentity with bounce MAIL FROM', () => {
    const template = synthWithOverrides({
      enableMailDnsRecords: true,
      dmarcPolicy: 'quarantine',
    });

    template.resourceCountIs('AWS::SES::EmailIdentity', 1);
    template.hasResourceProperties('AWS::SES::EmailIdentity', {
      EmailIdentity: 'example.com',
      DkimSigningAttributes: {
        NextSigningKeyLength: 'RSA_2048_BIT',
      },
      MailFromAttributes: {
        BehaviorOnMxFailure: 'USE_DEFAULT_VALUE',
        MailFromDomain: 'bounce.example.com',
      },
    });

    // 3 Easy DKIM CNAME records + bounce.example.com MX and SPF TXT
    const cnameRecords = template.findResources('AWS::Route53::RecordSet', {
      Properties: { Type: 'CNAME' },
    });
    expect(Object.keys(cnameRecords)).toHaveLength(3);

    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'bounce.example.com.',
      Type: 'MX',
      ResourceRecords: ['10 feedback-smtp.us-west-2.amazonses.com'],
    });

    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'bounce.example.com.',
      Type: 'TXT',
      ResourceRecords: ['"v=spf1 include:amazonses.com ~all"'],
    });

    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'example.com.',
      Type: 'MX',
      ResourceRecords: ['10 mail.example.com'],
    });

    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'example.com.',
      Type: 'TXT',
      ResourceRecords: ['"v=spf1 include:amazonses.com -all"'],
    });

    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: '_dmarc.example.com.',
      Type: 'TXT',
      ResourceRecords: [
        '"v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com; adkim=s; aspf=r"',
      ],
    });

    for (const [name, value] of [
      ['_caldavs._tcp.example.com.', '0 1 443 mail.example.com'],
      ['_carddavs._tcp.example.com.', '0 1 443 mail.example.com'],
      ['_imaps._tcp.example.com.', '0 1 993 mail.example.com'],
      ['_submissions._tcp.example.com.', '0 1 465 mail.example.com'],
    ]) {
      template.hasResourceProperties('AWS::Route53::RecordSet', {
        Name: name,
        Type: 'SRV',
        ResourceRecords: [value],
      });
    }
  });
});
