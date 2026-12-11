import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dlm from 'aws-cdk-lib/aws-dlm';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { CLOUDWATCH_NAMESPACE, PROJECT_NAME, SelfhostConfig } from '../props';

export interface MonitoringConstructProps {
  readonly config: SelfhostConfig;
  readonly instanceId: string;
}

export class MonitoringConstruct extends Construct {
  public readonly alertTopic: sns.Topic;
  public readonly systemStatusAlarm: cloudwatch.Alarm;
  public readonly instanceStatusAlarm: cloudwatch.Alarm;
  public readonly cpuSurplusAlarm: cloudwatch.Alarm;
  public readonly backupHeartbeatAlarm: cloudwatch.Alarm;
  public readonly dlmPolicy: dlm.CfnLifecyclePolicy;

  constructor(scope: Construct, id: string, props: MonitoringConstructProps) {
    super(scope, id);

    const { config, instanceId } = props;

    this.alertTopic = new sns.Topic(this, 'AlertTopic', {
      topicName: `${PROJECT_NAME}-alerts`,
      displayName: `${PROJECT_NAME} infrastructure alerts`,
    });
    this.alertTopic.addSubscription(new snsSubscriptions.EmailSubscription(config.alertEmail));

    // Allow AWS Budgets and CloudWatch Alarms to publish alerts directly to the SNS topic.
    this.alertTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowBudgetsAndCloudWatchPublish',
        effect: iam.Effect.ALLOW,
        principals: [
          new iam.ServicePrincipal('budgets.amazonaws.com'),
          new iam.ServicePrincipal('cloudwatch.amazonaws.com'),
        ],
        actions: ['sns:Publish'],
        resources: [this.alertTopic.topicArn],
      }),
    );

    const snsAction = new cwActions.SnsAction(this.alertTopic);

    // 1. System hardware/host impairment -> automatic EC2 recover + SNS alert
    this.systemStatusAlarm = new cloudwatch.Alarm(this, 'SystemStatusFailedAlarm', {
      alarmName: `${PROJECT_NAME}-status-check-failed-system`,
      alarmDescription: 'EC2 underlying host impairment detected; triggers automatic EC2 recover',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/EC2',
        metricName: 'StatusCheckFailed_System',
        dimensionsMap: { InstanceId: instanceId },
        period: cdk.Duration.minutes(1),
        statistic: 'Maximum',
      }),
      threshold: 1,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    this.systemStatusAlarm.addAlarmAction(
      new cwActions.Ec2Action(cwActions.Ec2InstanceAction.RECOVER),
      snsAction,
    );

    // 2. OS / instance reachability impairment -> SNS alert
    this.instanceStatusAlarm = new cloudwatch.Alarm(this, 'InstanceStatusFailedAlarm', {
      alarmName: `${PROJECT_NAME}-status-check-failed-instance`,
      alarmDescription: 'EC2 instance OS or network status check failed for 3 consecutive minutes',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/EC2',
        metricName: 'StatusCheckFailed_Instance',
        dimensionsMap: { InstanceId: instanceId },
        period: cdk.Duration.minutes(1),
        statistic: 'Maximum',
      }),
      threshold: 1,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    this.instanceStatusAlarm.addAlarmAction(snsAction);

    // 3. T4g unlimited CPU surplus charge alert (ADR-0005)
    this.cpuSurplusAlarm = new cloudwatch.Alarm(this, 'CpuSurplusCreditsChargedAlarm', {
      alarmName: `${PROJECT_NAME}-cpu-surplus-credits-charged`,
      alarmDescription: 't4g.medium incurred unlimited-mode CPU surplus credit charges (ADR-0005)',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/EC2',
        metricName: 'CPUSurplusCreditsCharged',
        dimensionsMap: { InstanceId: instanceId },
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 0,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    this.cpuSurplusAlarm.addAlarmAction(snsAction);

    // 4. Nightly backup heartbeat alarm: 26 consecutive 1-hour periods without BackupSuccess=1 -> ALARM
    // Uses 1-hour period (<= CloudWatch's 86400s period limit) across 26 evaluation periods.
    this.backupHeartbeatAlarm = new cloudwatch.Alarm(this, 'BackupHeartbeatAlarm', {
      alarmName: `${PROJECT_NAME}-backup-heartbeat-missing`,
      alarmDescription: 'Nightly restic backup did not emit BackupSuccess=1 within the last 26 hours',
      metric: new cloudwatch.Metric({
        namespace: CLOUDWATCH_NAMESPACE,
        metricName: 'BackupSuccess',
        period: cdk.Duration.hours(1),
        statistic: 'Maximum',
      }),
      threshold: 1,
      evaluationPeriods: 26,
      datapointsToAlarm: 26,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    this.backupHeartbeatAlarm.addAlarmAction(snsAction);

    // 5. DLM daily snapshot policy for the retained 40 GB /srv data volume (04:00 UTC, retain 7)
    const dlmRole = new iam.Role(this, 'DlmLifecycleRole', {
      roleName: `${PROJECT_NAME}-dlm-snapshot-role`,
      assumedBy: new iam.ServicePrincipal('dlm.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSDataLifecycleManagerServiceRole'),
      ],
    });

    this.dlmPolicy = new dlm.CfnLifecyclePolicy(this, 'SrvVolumeDailySnapshots', {
      description: 'Daily 0400 UTC EBS snapshots of vixygrey-server srv volume - keep 7',
      state: 'ENABLED',
      executionRoleArn: dlmRole.roleArn,
      policyDetails: {
        resourceTypes: ['VOLUME'],
        targetTags: [{ key: 'DlmSnapshot', value: 'daily' }],
        schedules: [
          {
            name: 'DailySrvSnapshot',
            copyTags: true,
            createRule: {
              interval: 24,
              intervalUnit: 'HOURS',
              times: ['04:00'],
            },
            retainRule: {
              count: 7,
            },
          },
        ],
      },
    });
  }
}
