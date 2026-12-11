#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { loadConfig, PROJECT_NAME } from '../lib/props';
import { ReplicaStack } from '../lib/replica-stack';
import { SelfhostStack } from '../lib/selfhost-stack';

const app = new cdk.App();

const configFile = app.node.tryGetContext('configFile') as string | undefined;
const config = loadConfig(configFile);

const replicaStack = new ReplicaStack(app, 'VixygreyServerReplicaStack', {
  env: {
    account: config.accountId,
    region: config.replicaRegion,
  },
  config,
  description: 'Cross-region S3 photo replica stack for vixygrey-server',
});

const mainStack = new SelfhostStack(app, 'VixygreyServerStack', {
  env: {
    account: config.accountId,
    region: config.awsRegion,
  },
  config,
  description: 'Primary AWS infrastructure stack for vixygrey-server',
});

mainStack.addStackDependency(replicaStack);

for (const stack of [replicaStack, mainStack]) {
  cdk.Tags.of(stack).add('Project', PROJECT_NAME);
  cdk.Tags.of(stack).add('ManagedBy', 'cdk');
}
