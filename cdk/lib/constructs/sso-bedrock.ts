import * as sso from 'aws-cdk-lib/aws-sso';
import { Construct } from 'constructs';
import { SelfhostConfig } from '../props';

export interface SsoBedrockConstructProps {
  readonly config: SelfhostConfig;
  readonly ssoInstanceArn: string;
}

export function buildBedrockInvokePolicyDocument(
  accountId: string,
  bedrockRegions: readonly string[],
): Record<string, unknown> {
  const resources: string[] = [];
  for (const region of bedrockRegions) {
    resources.push(
      `arn:aws:bedrock:${region}:${accountId}:inference-profile/*`,
      `arn:aws:bedrock:${region}:${accountId}:application-inference-profile/*`,
      `arn:aws:bedrock:${region}::foundation-model/*`,
    );
  }

  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'BedrockDesktopInvokeOnly',
        Effect: 'Allow',
        Action: [
          'bedrock:InvokeModel',
          'bedrock:InvokeModelWithResponseStream',
          'bedrock:Converse',
          'bedrock:ConverseStream',
        ],
        Resource: resources,
      },
    ],
  };
}

export class SsoBedrockConstruct extends Construct {
  public readonly permissionSet: sso.CfnPermissionSet;

  constructor(scope: Construct, id: string, props: SsoBedrockConstructProps) {
    super(scope, id);

    const policyDocument = buildBedrockInvokePolicyDocument(
      props.config.accountId,
      props.config.bedrockRegions,
    );
    this.permissionSet = new sso.CfnPermissionSet(this, 'BedrockInvokePermissionSet', {
      name: 'BedrockInvoke',
      description: 'Least-privilege desktop Amazon Bedrock inference access (ADR-0004)',
      instanceArn: props.ssoInstanceArn,
      sessionDuration: 'PT8H',
      inlinePolicy: policyDocument,
    });
  }
}
