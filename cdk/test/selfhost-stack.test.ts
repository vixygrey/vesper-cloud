import * as fs from 'fs';
import * as path from 'path';
import { Match, Template } from 'aws-cdk-lib/assertions';
import {
  buildArchiveWritePolicyDocument,
  buildBedrockInvokePolicyDocument,
  buildDriveSyncPolicyDocument,
} from '../lib/constructs/sso-device-access';
import { loadConfig, SelfhostConfig } from '../lib/props';
import { ReplicaStack } from '../lib/replica-stack';
import { SelfhostStack } from '../lib/selfhost-stack';
import { createTestApp } from './test-helpers';

function synthFullApp(overrides: Partial<SelfhostConfig> = {}) {
  const app = createTestApp();
  const base = loadConfig('config.example.json');
  const config: SelfhostConfig = { ...base, ...overrides };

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
    replicaStack,
    mainStack,
    replicaTemplate: Template.fromStack(replicaStack),
    mainTemplate: Template.fromStack(mainStack),
  };
}

describe('MonitoringConstruct, BudgetsConstruct, SsoBedrockConstruct, and Full Stack Wiring', () => {
  test('MonitoringConstruct creates SNS alert topic, 4 CloudWatch alarms (incl. EC2 recover and 26h backup heartbeat), and daily 04:00 UTC DLM policy', () => {
    const { mainTemplate } = synthFullApp();

    mainTemplate.resourceCountIs('AWS::SNS::Topic', 1);
    mainTemplate.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'admin@example.com',
    });

    mainTemplate.resourceCountIs('AWS::CloudWatch::Alarm', 4);

    // 1. System status check alarm with EC2 recover action + SNS
    mainTemplate.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'yozakura-status-check-system',
      MetricName: 'StatusCheckFailed_System',
      Namespace: 'AWS/EC2',
      Period: 60,
      EvaluationPeriods: 2,
      Threshold: 1,
      AlarmActions: Match.arrayWith([
        {
          'Fn::Join': [
            '',
            ['arn:', { Ref: 'AWS::Partition' }, ':automate:us-west-2:ec2:recover'],
          ],
        },
        { Ref: Match.stringLikeRegexp('^MonitoringAlertTopic') },
      ]),
    });

    // 2. Instance status check alarm
    mainTemplate.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'yozakura-status-check-instance',
      MetricName: 'StatusCheckFailed_Instance',
      Namespace: 'AWS/EC2',
      Period: 60,
      EvaluationPeriods: 3,
      Threshold: 1,
    });

    // 3. CPU surplus credit alarm (ADR-0005)
    mainTemplate.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'yozakura-cpu-surplus-credits',
      MetricName: 'CPUSurplusCreditsCharged',
      Namespace: 'AWS/EC2',
      Period: 300,
      Threshold: 0,
      ComparisonOperator: 'GreaterThanThreshold',
    });

    // 4. Backup heartbeat alarm (1h period <= 86400s cap, 26 consecutive breaching periods)
    mainTemplate.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'yozakura-backup-heartbeat',
      Namespace: 'VixygreyServer',
      MetricName: 'BackupSuccess',
      Period: 3600,
      EvaluationPeriods: 26,
      DatapointsToAlarm: 26,
      Threshold: 1,
      TreatMissingData: 'breaching',
    });

    // 5. DLM daily snapshot policy targeting DlmSnapshot=daily at 04:00 UTC keeping 7
    mainTemplate.resourceCountIs('AWS::DLM::LifecyclePolicy', 1);
    mainTemplate.hasResourceProperties('AWS::DLM::LifecyclePolicy', {
      State: 'ENABLED',
      PolicyDetails: {
        ResourceTypes: ['VOLUME'],
        TargetTags: [{ Key: 'DlmSnapshot', Value: 'daily' }],
        Schedules: [
          Match.objectLike({
            CopyTags: true,
            CreateRule: { Interval: 24, IntervalUnit: 'HOURS', Times: ['04:00'] },
            RetainRule: { Count: 7 },
          }),
        ],
      },
    });
  });

  test('BudgetsConstruct provisions total cost, UsageTypeGroup internet egress, AWS Marketplace Bedrock, and native Bedrock budgets', () => {
    const { mainTemplate } = synthFullApp();

    mainTemplate.resourceCountIs('AWS::Budgets::Budget', 4);

    // Total monthly cost budget
    mainTemplate.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetName: 'vixygrey-server-monthly-total-cost',
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
        BudgetLimit: { Amount: 50, Unit: 'USD' },
      }),
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({
          Notification: Match.objectLike({ NotificationType: 'ACTUAL', Threshold: 80 }),
        }),
        Match.objectLike({
          Notification: Match.objectLike({ NotificationType: 'FORECASTED', Threshold: 100 }),
        }),
      ]),
    });

    // Internet egress usage budget using UsageTypeGroup (not unprefixed DataTransfer-Out-Bytes)
    mainTemplate.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetName: 'vixygrey-server-monthly-egress-gb',
        BudgetType: 'USAGE',
        BudgetLimit: { Amount: 100, Unit: 'GB' },
        CostFilters: {
          UsageTypeGroup: [
            'EC2: Data Transfer - Internet (Out)',
            'S3: Data Transfer - Internet (Out)',
          ],
        },
      }),
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({
          Notification: Match.objectLike({ NotificationType: 'ACTUAL', Threshold: 70 }),
        }),
        Match.objectLike({
          Notification: Match.objectLike({ NotificationType: 'ACTUAL', Threshold: 90 }),
        }),
      ]),
    });

    // AWS Marketplace budget capturing Anthropic Claude Bedrock billing
    mainTemplate.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetName: 'vixygrey-server-monthly-bedrock-marketplace-cost',
        BudgetType: 'COST',
        BudgetLimit: { Amount: 50, Unit: 'USD' },
        CostFilters: {
          BillingEntity: ['AWS Marketplace'],
        },
      }),
    });

    // Native Amazon Bedrock budget
    mainTemplate.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetName: 'vixygrey-server-monthly-bedrock-native-cost',
        BudgetType: 'COST',
        BudgetLimit: { Amount: 50, Unit: 'USD' },
        CostFilters: {
          Service: ['Amazon Bedrock'],
        },
      }),
    });
  });

  test('SsoDeviceAccessConstruct is omitted by default and synthesizes BedrockInvoke, DriveSync, and ArchiveWrite PermissionSets matching clients/desktop JSON exports', () => {
    const defaultApp = synthFullApp();
    defaultApp.mainTemplate.resourceCountIs('AWS::SSO::PermissionSet', 0);

    const ssoApp = synthFullApp({
      ssoInstanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef',
    });
    ssoApp.mainTemplate.resourceCountIs('AWS::SSO::PermissionSet', 3);

    const bedrockDoc = buildBedrockInvokePolicyDocument('123456789012', [
      'us-west-2',
      'us-east-1',
      'us-east-2',
    ]);
    const driveDoc = buildDriveSyncPolicyDocument('vg-000000');
    const archiveDoc = buildArchiveWritePolicyDocument('vg-000000');

    ssoApp.mainTemplate.hasResourceProperties('AWS::SSO::PermissionSet', {
      Name: 'BedrockInvoke',
      InstanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef',
      SessionDuration: 'PT8H',
      InlinePolicy: bedrockDoc,
    });

    ssoApp.mainTemplate.hasResourceProperties('AWS::SSO::PermissionSet', {
      Name: 'DriveSync',
      InstanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef',
      SessionDuration: 'PT8H',
      InlinePolicy: driveDoc,
    });

    ssoApp.mainTemplate.hasResourceProperties('AWS::SSO::PermissionSet', {
      Name: 'ArchiveWrite',
      InstanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef',
      SessionDuration: 'PT4H',
      InlinePolicy: archiveDoc,
    });

    // Verify explicit denies, s3:ListBucketMultipartUploads on ArchiveWrite, and zero replica access
    const driveJson = JSON.stringify(driveDoc);
    const archiveJson = JSON.stringify(archiveDoc);
    expect(driveJson).toContain('s3:DeleteObjectVersion');
    expect(driveJson).not.toContain('drive-replica');
    expect(driveJson).not.toContain('-archive');
    expect(archiveJson).toContain('s3:ListBucketMultipartUploads');
    expect(archiveJson).toContain('s3:BypassGovernanceRetention');
    expect(archiveJson).toContain('s3:PutObjectRetention');
    expect(archiveJson).toContain('s3:DeleteObject*');
    expect(archiveJson).not.toContain('drive-replica');
    expect(archiveJson).not.toContain('ente-photos-replica');

    // Exported multi-account JSON files under clients/desktop/ must stay strictly in sync
    const repoRoot = path.resolve(__dirname, '../..');
    const exportedDrive = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'clients/desktop/drive-sync-permission-set.json'), 'utf8'),
    ) as Record<string, unknown>;
    const exportedArchive = JSON.parse(
      fs.readFileSync(
        path.join(repoRoot, 'clients/desktop/archive-write-permission-set.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    expect(exportedDrive).toEqual(buildDriveSyncPolicyDocument('<bucket-prefix>'));
    expect(exportedArchive).toEqual(buildArchiveWritePolicyDocument('<bucket-prefix>'));
  });

  test('SelfhostStack depends on ReplicaStack across regions', () => {
    const { mainStack, replicaStack } = synthFullApp();
    expect(mainStack.dependencies).toContain(replicaStack);
    expect(mainStack.region).toBe('us-west-2');
    expect(replicaStack.region).toBe('us-east-2');
  });

  test('Phase 2 default config synthesizes mail DNS records (MX, SPF, DMARC p=none, 4 SRV, 3 Easy DKIM CNAMEs, bounce MAIL FROM) and SES EmailIdentity', () => {
    const { mainTemplate } = synthFullApp();

    mainTemplate.resourceCountIs('AWS::SES::EmailIdentity', 1);
    mainTemplate.hasResourceProperties('AWS::SES::EmailIdentity', {
      EmailIdentity: 'example.com',
      DkimSigningAttributes: { NextSigningKeyLength: 'RSA_2048_BIT' },
      MailFromAttributes: { MailFromDomain: 'bounce.example.com' },
    });

    mainTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'example.com.',
      Type: 'MX',
      ResourceRecords: ['10 mail.example.com'],
    });
    mainTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'example.com.',
      Type: 'TXT',
      ResourceRecords: ['"v=spf1 include:amazonses.com -all"'],
    });
    mainTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: '_dmarc.example.com.',
      Type: 'TXT',
      ResourceRecords: ['"v=DMARC1; p=none; rua=mailto:dmarc@example.com; adkim=s; aspf=r"'],
    });
    mainTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'bounce.example.com.',
      Type: 'MX',
      ResourceRecords: ['10 feedback-smtp.us-west-2.amazonses.com'],
    });
    mainTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'bounce.example.com.',
      Type: 'TXT',
      ResourceRecords: ['"v=spf1 include:amazonses.com ~all"'],
    });

    const dkimCnames = mainTemplate.findResources('AWS::Route53::RecordSet', {
      Properties: { Type: 'CNAME' },
    });
    expect(Object.keys(dkimCnames)).toHaveLength(3);

    const srvRecords = mainTemplate.findResources('AWS::Route53::RecordSet', {
      Properties: { Type: 'SRV' },
    });
    expect(Object.keys(srvRecords)).toHaveLength(4);
  });
});
