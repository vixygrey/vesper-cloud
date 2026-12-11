import { Match, Template } from 'aws-cdk-lib/assertions';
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

describe('SecretsConstruct and DnsMailConstruct', () => {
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

  test('DnsMailConstruct creates public A records strictly for exposure=public hostnames and omits all VPN/retired names', () => {
    const template = synthWithOverrides({ enableMailDnsRecords: false });

    const aRecords = template.findResources('AWS::Route53::RecordSet', {
      Properties: { Type: 'A' },
    });
    expect(Object.keys(aRecords)).toHaveLength(3);

    for (const label of ['mail', 'ntfy', 'autoconfig']) {
      template.hasResourceProperties('AWS::Route53::RecordSet', {
        Name: `${label}.example.com.`,
        Type: 'A',
        TTL: '300',
      });
    }

    const allNames = Object.values(aRecords).map(
      (r) => (r.Properties as { Name: string }).Name,
    );
    for (const hidden of [
      'git',
      'rss',
      'photos-api',
      'atuin',
      'files',
      'photos',
      'albums',
      'links',
    ]) {
      expect(allNames).not.toContain(`${hidden}.example.com.`);
    }

    // No SES EmailIdentity or MX/SRV/DMARC records when enableMailDnsRecords is false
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
