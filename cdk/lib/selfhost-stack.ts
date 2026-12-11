import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { ConfigBundleConstruct } from './constructs/config-bundle';
import { DnsMailConstruct } from './constructs/dns-mail';
import { NetworkingConstruct } from './constructs/networking';
import { SecretsConstruct } from './constructs/secrets';
import { StorageConstruct } from './constructs/storage';
import { SelfhostConfig } from './props';

export interface SelfhostStackProps extends cdk.StackProps {
  readonly config: SelfhostConfig;
}

export class SelfhostStack extends cdk.Stack {
  public readonly networking: NetworkingConstruct;
  public readonly storage: StorageConstruct;
  public readonly dnsMail: DnsMailConstruct;
  public readonly secrets: SecretsConstruct;
  public readonly configBundle: ConfigBundleConstruct;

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
    this.configBundle = new ConfigBundleConstruct(this, 'ConfigBundle', {
      config: props.config,
      hostedZoneId: this.dnsMail.hostedZone.hostedZoneId,
    });

    new cdk.CfnOutput(this, 'ElasticIpAddress', {
      value: this.networking.eip.ref,
      description: 'Retained Elastic IP address for vixygrey-server',
    });
  }
}
