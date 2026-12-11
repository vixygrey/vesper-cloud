import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { HOST_NAME, SelfhostConfig } from './props';

export const HEALTH_STACK_REGION = 'us-east-1';

export interface HealthStackProps extends cdk.StackProps {
  readonly config: SelfhostConfig;
}

/**
 * Dedicated `us-east-1` stack owning Route 53 public endpoint health checks, CloudWatch alarms,
 * and a `us-east-1` SNS email topic (FR-OPS-002, SDS §2.9, ADR-0021).
 * AWS publishes global `AWS/Route53` `HealthCheckStatus` metrics exclusively in `us-east-1`.
 */
export class HealthStack extends cdk.Stack {
  public readonly alertTopic: sns.Topic;
  public readonly mailHttpsCheck: route53.CfnHealthCheck;
  public readonly mailSmtpCheck: route53.CfnHealthCheck;
  public readonly ntfyHttpsCheck: route53.CfnHealthCheck;
  public readonly mailHttpsAlarm: cloudwatch.Alarm;
  public readonly mailSmtpAlarm: cloudwatch.Alarm;
  public readonly ntfyHttpsAlarm: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: HealthStackProps) {
    super(scope, id, props);

    const { config } = props;
    const mailFqdn = `mail.${config.domainName}`;
    const ntfyFqdn = `ntfy.${config.domainName}`;

    this.alertTopic = new sns.Topic(this, 'HealthAlertTopic', {
      topicName: `${HOST_NAME}-health-alerts`,
      displayName: `${HOST_NAME} Public Endpoint Health Alerts`,
    });
    this.alertTopic.addSubscription(new snsSubscriptions.EmailSubscription(config.alertEmail));

    this.alertTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchPublishHealthAlerts',
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alertTopic.topicArn],
      }),
    );

    const snsAction = new cwActions.SnsAction(this.alertTopic);

    // 1. mail.<domain>:443 HTTPS unauthenticated Stalwart liveness probe (/healthz/live)
    this.mailHttpsCheck = new route53.CfnHealthCheck(this, 'MailHttpsHealthCheck', {
      healthCheckConfig: {
        type: 'HTTPS',
        fullyQualifiedDomainName: mailFqdn,
        port: 443,
        resourcePath: '/healthz/live',
        enableSni: true,
        requestInterval: 30,
        failureThreshold: 3,
      },
      healthCheckTags: [{ key: 'Name', value: `${HOST_NAME}-health-mail-https` }],
    });

    this.mailHttpsAlarm = this.createHealthAlarm(
      'MailHttpsHealthAlarm',
      `${HOST_NAME}-health-mail-https`,
      `Public HTTPS liveness probe failed on https://${mailFqdn}/healthz/live`,
      this.mailHttpsCheck.attrHealthCheckId,
      snsAction,
    );

    // 2. mail.<domain>:25 TCP inbound SMTP listener
    this.mailSmtpCheck = new route53.CfnHealthCheck(this, 'MailSmtpHealthCheck', {
      healthCheckConfig: {
        type: 'TCP',
        fullyQualifiedDomainName: mailFqdn,
        port: 25,
        requestInterval: 30,
        failureThreshold: 3,
      },
      healthCheckTags: [{ key: 'Name', value: `${HOST_NAME}-health-mail-smtp` }],
    });

    this.mailSmtpAlarm = this.createHealthAlarm(
      'MailSmtpHealthAlarm',
      `${HOST_NAME}-health-mail-smtp`,
      `Public inbound SMTP TCP probe failed on ${mailFqdn}:25`,
      this.mailSmtpCheck.attrHealthCheckId,
      snsAction,
    );

    // 3. ntfy.<domain>:443 HTTPS health endpoint (/v1/health)
    this.ntfyHttpsCheck = new route53.CfnHealthCheck(this, 'NtfyHttpsHealthCheck', {
      healthCheckConfig: {
        type: 'HTTPS',
        fullyQualifiedDomainName: ntfyFqdn,
        port: 443,
        resourcePath: '/v1/health',
        enableSni: true,
        requestInterval: 30,
        failureThreshold: 3,
      },
      healthCheckTags: [{ key: 'Name', value: `${HOST_NAME}-health-ntfy-https` }],
    });

    this.ntfyHttpsAlarm = this.createHealthAlarm(
      'NtfyHttpsHealthAlarm',
      `${HOST_NAME}-health-ntfy-https`,
      `Public HTTPS health probe failed on https://${ntfyFqdn}/v1/health`,
      this.ntfyHttpsCheck.attrHealthCheckId,
      snsAction,
    );

    new cdk.CfnOutput(this, 'HealthAlertTopicArn', {
      value: this.alertTopic.topicArn,
      description: 'us-east-1 SNS topic ARN for Route 53 public endpoint health alarms',
    });
  }

  private createHealthAlarm(
    id: string,
    alarmName: string,
    alarmDescription: string,
    healthCheckId: string,
    snsAction: cwActions.SnsAction,
  ): cloudwatch.Alarm {
    const alarm = new cloudwatch.Alarm(this, id, {
      alarmName,
      alarmDescription,
      metric: new cloudwatch.Metric({
        namespace: 'AWS/Route53',
        metricName: 'HealthCheckStatus',
        dimensionsMap: { HealthCheckId: healthCheckId },
        period: cdk.Duration.minutes(1),
        statistic: 'Minimum',
      }),
      threshold: 1,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    alarm.addAlarmAction(snsAction);
    return alarm;
  }
}
