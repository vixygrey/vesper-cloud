import * as path from 'path';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3Assets from 'aws-cdk-lib/aws-s3-assets';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { SelfhostConfig } from '../props';
import { SSM_CONFIG_PATHS } from './secrets';

export interface ConfigBundleConstructProps {
  readonly config: SelfhostConfig;
  readonly hostedZoneId: string;
  readonly srvVolumeId?: string;
  readonly hostDirPath?: string;
}

export class ConfigBundleConstruct extends Construct {
  public readonly asset: s3Assets.Asset;
  public readonly bundleUriParameter: ssm.StringParameter;
  public readonly hostEnvParameter: ssm.StringParameter;

  constructor(scope: Construct, id: string, props: ConfigBundleConstructProps) {
    super(scope, id);

    const hostDir = props.hostDirPath ?? path.resolve(__dirname, '../../../host');

    this.asset = new s3Assets.Asset(this, 'HostBundleAsset', {
      path: hostDir,
      exclude: ['**/.DS_Store', '**/__pycache__/**'],
    });

    // Constant UserData reads this SSM parameter at boot and on SSM Run Command config deploys
    // so editing files under host/ updates only this parameter and never replaces the EC2 instance.
    this.bundleUriParameter = new ssm.StringParameter(this, 'BundleS3UriParameter', {
      parameterName: SSM_CONFIG_PATHS.bundleS3Uri,
      stringValue: `s3://${this.asset.s3BucketName}/${this.asset.s3ObjectKey}`,
      description: 'Current S3 asset URI of the vixygrey-server host/ config bundle',
    });

    const hostEnvLines = [
      `DOMAIN_NAME=${props.config.domainName}`,
      `BUCKET_PREFIX=${props.config.bucketPrefix}`,
      `AWS_REGION=${props.config.awsRegion}`,
      `SES_REGION=${props.config.sesRegion}`,
      `REPLICA_REGION=${props.config.replicaRegion}`,
      `HOSTED_ZONE_ID=${props.hostedZoneId}`,
      `SERVICE_HOSTNAMES=${props.config.serviceHostnames.join(',')}`,
    ];
    if (props.srvVolumeId) {
      hostEnvLines.push(`SRV_VOLUME_ID=${props.srvVolumeId}`);
    }

    this.hostEnvParameter = new ssm.StringParameter(this, 'HostEnvParameter', {
      parameterName: SSM_CONFIG_PATHS.hostEnv,
      stringValue: `${hostEnvLines.join('\n')}\n`,
      description: 'Non-secret host environment metadata rendered by bootstrap.sh',
    });
  }

  public grantRead(grantee: iam.IGrantable): void {
    this.asset.grantRead(grantee);
  }
}
