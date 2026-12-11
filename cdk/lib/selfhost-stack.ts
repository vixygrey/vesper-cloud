import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { NetworkingConstruct } from './constructs/networking';
import { StorageConstruct } from './constructs/storage';
import { SelfhostConfig } from './props';

export interface SelfhostStackProps extends cdk.StackProps {
  readonly config: SelfhostConfig;
}

export class SelfhostStack extends cdk.Stack {
  public readonly networking: NetworkingConstruct;
  public readonly storage: StorageConstruct;

  constructor(scope: Construct, id: string, props: SelfhostStackProps) {
    super(scope, id, props);

    this.networking = new NetworkingConstruct(this, 'Networking');
    this.storage = new StorageConstruct(this, 'Storage', { config: props.config });

    new cdk.CfnOutput(this, 'ElasticIpAddress', {
      value: this.networking.eip.ref,
      description: 'Retained Elastic IP address for vixygrey-server',
    });
  }
}
