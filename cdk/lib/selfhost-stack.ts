import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { BudgetsConstruct } from './constructs/budgets';
import { ComputeConstruct } from './constructs/compute';
import { DeployConstruct } from './constructs/deploy';
import { DnsMailConstruct } from './constructs/dns-mail';
import { MonitoringConstruct } from './constructs/monitoring';
import { NetworkingConstruct } from './constructs/networking';
import { NixCacheConstruct } from './constructs/nix-cache';
import { SecretsConstruct } from './constructs/secrets';
import { SsoDeviceAccessConstruct } from './constructs/sso-device-access';
import { StorageConstruct } from './constructs/storage';
import { SelfhostConfig } from './props';
export interface SelfhostStackProps extends cdk.StackProps {
  readonly config: SelfhostConfig;
}

export class SelfhostStack extends cdk.Stack {
  public readonly networking: NetworkingConstruct;
  public readonly storage: StorageConstruct;
  public readonly nixCache: NixCacheConstruct;
  public readonly dnsMail: DnsMailConstruct;
  public readonly secrets: SecretsConstruct;
  public readonly compute: ComputeConstruct;
  public readonly deploy: DeployConstruct;
  public readonly monitoring: MonitoringConstruct;
  public readonly budgets: BudgetsConstruct;
  public readonly ssoDeviceAccess?: SsoDeviceAccessConstruct;
  constructor(scope: Construct, id: string, props: SelfhostStackProps) {
    super(scope, id, props);

    this.networking = new NetworkingConstruct(this, 'Networking');
    this.storage = new StorageConstruct(this, 'Storage', { config: props.config });
    this.nixCache = new NixCacheConstruct(this, 'NixCache', { config: props.config });
    this.dnsMail = new DnsMailConstruct(this, 'DnsMail', {
      config: props.config,
      elasticIpAddress: this.networking.eip.ref,
    });
    this.secrets = new SecretsConstruct(this, 'Secrets', {
      config: props.config,
      hostedZoneId: this.dnsMail.hostedZone.hostedZoneId,
      entePhotosBucket: this.storage.entePhotosBucket,
      mailBlobsBucket: this.storage.mailBlobsBucket,
      driveBucket: this.storage.driveBucket,
    });
    this.compute = new ComputeConstruct(this, 'Compute', {
      config: props.config,
      vpc: this.networking.vpc,
      securityGroup: this.networking.securityGroup,
      eipAllocationId: this.networking.eip.attrAllocationId,
      hostedZoneId: this.dnsMail.hostedZone.hostedZoneId,
      primaryBuckets: this.storage.primaryBuckets,
      nixCacheBucket: this.nixCache.bucket,
    });
    this.deploy = new DeployConstruct(this, 'Deploy', {
      config: props.config,
      nixCache: this.nixCache,
    });
    this.monitoring = new MonitoringConstruct(this, 'Monitoring', {
      config: props.config,
      instanceId: this.compute.instance.ref,
    });
    this.budgets = new BudgetsConstruct(this, 'Budgets', {
      config: props.config,
      alertTopicArn: this.monitoring.alertTopic.topicArn,
    });

    if (props.config.ssoInstanceArn) {
      this.ssoDeviceAccess = new SsoDeviceAccessConstruct(this, 'SsoDeviceAccess', {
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
    new cdk.CfnOutput(this, 'NixCacheBucketName', {
      value: this.nixCache.bucket.bucketName,
      description: 'Private S3 Nix binary cache bucket for CI-signed ARM64 closures',
    });
    new cdk.CfnOutput(this, 'GithubDeployRoleArn', {
      value: this.deploy.ciDeployRole.roleArn,
      description: 'Branch-locked GitHub OIDC role ARN for Nix binary cache push and Selfhost-Switch',
    });
    new cdk.CfnOutput(this, 'GithubAmiBuildRoleArn', {
      value: this.deploy.amiBuildRole.roleArn,
      description: 'Manual ami.yml GitHub OIDC role ARN for custom NixOS ARM64 AMI registration',
    });
    new cdk.CfnOutput(this, 'AmiImportBucketName', {
      value: this.deploy.amiImportBucket.bucketName,
      description: 'Ephemeral S3 staging bucket for EC2 VM Import snapshot uploads',
    });
    new cdk.CfnOutput(this, 'SelfhostSwitchDocumentName', {
      value: this.deploy.switchDocument.name!,
      description: 'SSM Run Command document name for pull-based NixOS switch and rollback',
    });
  }
}
