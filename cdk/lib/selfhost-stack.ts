import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { BudgetsConstruct } from './constructs/budgets';
import { ComputeConstruct } from './constructs/compute';
import { ConfigBundleConstruct } from './constructs/config-bundle';
import { DnsMailConstruct } from './constructs/dns-mail';
import { MonitoringConstruct } from './constructs/monitoring';
import { NetworkingConstruct } from './constructs/networking';
import { SecretsConstruct } from './constructs/secrets';
import { SsoBedrockConstruct } from './constructs/sso-bedrock';
import { StorageConstruct } from './constructs/storage';
import { SelfhostConfig } from './props';

export interface SelfhostStackProps extends cdk.StackProps {
  readonly config: SelfhostConfig;
  readonly hostDirPath?: string;
}

export class SelfhostStack extends cdk.Stack {
  public readonly networking: NetworkingConstruct;
  public readonly storage: StorageConstruct;
  public readonly dnsMail: DnsMailConstruct;
  public readonly secrets: SecretsConstruct;
  public readonly compute: ComputeConstruct;
  public readonly configBundle: ConfigBundleConstruct;
  public readonly monitoring: MonitoringConstruct;
  public readonly budgets: BudgetsConstruct;
  public readonly ssoBedrock?: SsoBedrockConstruct;

  constructor(scope: Construct, id: string, props: SelfhostStackProps) {
    super(scope, id, props);

    this.networking = new NetworkingConstruct(this, 'Networking');
    this.storage = new StorageConstruct(this, 'Storage', { config: props.config });
    this.dnsMail = new DnsMailConstruct(this, 'DnsMail', {
      config: props.config,
      elasticIpAddress: this.networking.eip.ref,
    });
    this.secrets = new SecretsConstruct(this, 'Secrets', {
      config: props.config,
      hostedZoneId: this.dnsMail.hostedZone.hostedZoneId,
      entePhotosBucket: this.storage.entePhotosBucket,
      mailBlobsBucket: this.storage.mailBlobsBucket,
    });
    this.compute = new ComputeConstruct(this, 'Compute', {
      config: props.config,
      vpc: this.networking.vpc,
      securityGroup: this.networking.securityGroup,
      eipAllocationId: this.networking.eip.attrAllocationId,
      hostedZoneId: this.dnsMail.hostedZone.hostedZoneId,
      primaryBuckets: this.storage.primaryBuckets,
    });
    this.configBundle = new ConfigBundleConstruct(this, 'ConfigBundle', {
      config: props.config,
      hostedZoneId: this.dnsMail.hostedZone.hostedZoneId,
      srvVolumeId: this.compute.dataVolume.volumeId,
      hostDirPath: props.hostDirPath,
    });
    this.configBundle.grantRead(this.compute.role);

    // Guarantee SSM bundle URI, SHA-256, and host-env parameters exist before first-boot UserData runs.
    this.compute.instance.node.addDependency(
      this.configBundle.bundleUriParameter,
      this.configBundle.bundleSha256Parameter,
      this.configBundle.hostEnvParameter,
    );

    this.monitoring = new MonitoringConstruct(this, 'Monitoring', {
      config: props.config,
      instanceId: this.compute.instance.ref,
    });
    this.budgets = new BudgetsConstruct(this, 'Budgets', {
      config: props.config,
      alertTopicArn: this.monitoring.alertTopic.topicArn,
    });

    if (props.config.ssoInstanceArn) {
      this.ssoBedrock = new SsoBedrockConstruct(this, 'SsoBedrock', {
        config: props.config,
        ssoInstanceArn: props.config.ssoInstanceArn,
      });
    }

    new cdk.CfnOutput(this, 'ElasticIpAddress', {
      value: this.networking.eip.ref,
      description: 'Retained Elastic IP address for vixygrey-server',
    });
    new cdk.CfnOutput(this, 'InstanceId', {
      value: this.compute.instance.ref,
      description: 'EC2 instance ID for vixygrey-server',
    });
    new cdk.CfnOutput(this, 'SrvDataVolumeId', {
      value: this.compute.dataVolume.volumeId,
      description: 'Retained 40 GB gp3 /srv data volume ID',
    });
    new cdk.CfnOutput(this, 'AlertTopicArn', {
      value: this.monitoring.alertTopic.topicArn,
      description: 'SNS topic ARN for CloudWatch and AWS Budgets alerts',
    });
  }
}
