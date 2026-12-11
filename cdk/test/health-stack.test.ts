import { Match, Template } from 'aws-cdk-lib/assertions';
import { HEALTH_STACK_REGION, HealthStack } from '../lib/health-stack';
import { loadConfig } from '../lib/props';
import { createTestApp } from './test-helpers';

describe('VixygreyServerHealthStack (us-east-1)', () => {
  const app = createTestApp();
  const config = loadConfig('config.example.json');
  const stack = new HealthStack(app, 'VixygreyServerHealthStack', {
    env: { account: config.accountId, region: HEALTH_STACK_REGION },
    config,
  });
  const template = Template.fromStack(stack);

  test('deploys to us-east-1 with a dedicated SNS email topic subscribed to alertEmail', () => {
    expect(stack.region).toBe('us-east-1');
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.hasResourceProperties('AWS::SNS::Topic', {
      TopicName: 'yozakura-health-alerts',
    });
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'admin@example.com',
    });
  });

  test('creates all 3 Route 53 public endpoint health checks (/healthz/live, TCP 25, /v1/health)', () => {
    template.resourceCountIs('AWS::Route53::HealthCheck', 3);

    template.hasResourceProperties('AWS::Route53::HealthCheck', {
      HealthCheckConfig: Match.objectLike({
        Type: 'HTTPS',
        FullyQualifiedDomainName: 'mail.example.com',
        Port: 443,
        ResourcePath: '/healthz/live',
        EnableSNI: true,
      }),
    });

    template.hasResourceProperties('AWS::Route53::HealthCheck', {
      HealthCheckConfig: Match.objectLike({
        Type: 'TCP',
        FullyQualifiedDomainName: 'mail.example.com',
        Port: 25,
      }),
    });

    template.hasResourceProperties('AWS::Route53::HealthCheck', {
      HealthCheckConfig: Match.objectLike({
        Type: 'HTTPS',
        FullyQualifiedDomainName: 'ntfy.example.com',
        Port: 443,
        ResourcePath: '/v1/health',
        EnableSNI: true,
      }),
    });
  });

  test('wires 3 AWS/Route53 HealthCheckStatus alarms to the us-east-1 SNS topic', () => {
    template.resourceCountIs('AWS::CloudWatch::Alarm', 3);

    for (const alarmName of [
      'yozakura-health-mail-https',
      'yozakura-health-mail-smtp',
      'yozakura-health-ntfy-https',
    ]) {
      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: alarmName,
        Namespace: 'AWS/Route53',
        MetricName: 'HealthCheckStatus',
        Period: 60,
        EvaluationPeriods: 2,
        Threshold: 1,
        ComparisonOperator: 'LessThanThreshold',
        TreatMissingData: 'breaching',
        AlarmActions: [{ Ref: Match.stringLikeRegexp('^HealthAlertTopic') }],
      });
    }
  });
});
