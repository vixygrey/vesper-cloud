#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { HEALTH_STACK_REGION, HealthStack } from '../lib/health-stack';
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
  description: 'Cross-region S3 photo and drive replica stack for vixygrey-server',
});

const mainStack = new SelfhostStack(app, 'VixygreyServerStack', {
  env: {
    account: config.accountId,
    region: config.awsRegion,
  },
  config,
  description: 'Primary AWS infrastructure stack for vixygrey-server (yozakura)',
});

const healthStack = new HealthStack(app, 'VixygreyServerHealthStack', {
  env: {
    account: config.accountId,
    region: HEALTH_STACK_REGION,
  },
  config,
  description: 'us-east-1 Route 53 public endpoint health checks and alarms for yozakura',
});

mainStack.addStackDependency(replicaStack);
healthStack.addStackDependency(mainStack);

for (const stack of [replicaStack, mainStack, healthStack]) {
  cdk.Tags.of(stack).add('Project', PROJECT_NAME);
  cdk.Tags.of(stack).add('ManagedBy', 'cdk');
}
