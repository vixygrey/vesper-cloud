import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { CLOUDWATCH_NAMESPACE, PROJECT_NAME, SelfhostConfig, SSM_PREFIX } from '../props';
import { buildAcmeDns01Statements, SSM_CONFIG_PATHS } from './secrets';

export const UBUNTU_2404_ARM64_AMI_SSM_PARAM =
  '/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id';

// Official AWS CLI v2 PGP signing key fingerprint (verified before executing installer).
export const AWS_CLI_PGP_FINGERPRINT = 'FB5DB77FD5C118B80511ADA8A6310ACC4672475C';

export const CONSTANT_USER_DATA_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq unzip jq curl gnupg ca-certificates

if ! command -v aws >/dev/null 2>&1; then
  AWS_CLI_GPG_FPR="${AWS_CLI_PGP_FINGERPRINT}"
  curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip" -o /tmp/awscliv2.zip
  curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip.sig" -o /tmp/awscliv2.zip.sig
  gpg --batch --keyserver hkps://keys.openpgp.org --recv-keys "\${AWS_CLI_GPG_FPR}" \\
    || gpg --batch --keyserver hkps://keyserver.ubuntu.com --recv-keys "\${AWS_CLI_GPG_FPR}"
  gpg --batch --verify /tmp/awscliv2.zip.sig /tmp/awscliv2.zip
  unzip -q -o /tmp/awscliv2.zip -d /tmp
  /tmp/aws/install --update
  rm -rf /tmp/aws /tmp/awscliv2.zip /tmp/awscliv2.zip.sig
fi

IMDS_TOKEN="$(curl -fsS -X PUT "http://169.254.169.254/latest/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")"
AWS_REGION="$(curl -fsS -H "X-aws-ec2-metadata-token: \${IMDS_TOKEN}" http://169.254.169.254/latest/meta-data/placement/region)"

BUNDLE_URI="$(aws ssm get-parameter --region "\${AWS_REGION}" --name ${SSM_CONFIG_PATHS.bundleS3Uri} --query 'Parameter.Value' --output text)"
mkdir -p /opt/${PROJECT_NAME}/host
aws s3 cp "\${BUNDLE_URI}" /opt/${PROJECT_NAME}/bundle.zip --region "\${AWS_REGION}"
unzip -q -o /opt/${PROJECT_NAME}/bundle.zip -d /opt/${PROJECT_NAME}/host
chmod +x /opt/${PROJECT_NAME}/host/bootstrap.sh
/opt/${PROJECT_NAME}/host/bootstrap.sh
`;

export interface ComputeConstructProps {
  readonly config: SelfhostConfig;
  readonly vpc: ec2.IVpc;
  readonly securityGroup: ec2.ISecurityGroup;
  readonly eipAllocationId: string;
  readonly hostedZoneId: string;
  readonly primaryBuckets: readonly s3.IBucket[];
}

export class ComputeConstruct extends Construct {
  public readonly role: iam.Role;
  public readonly launchTemplate: ec2.LaunchTemplate;
  public readonly instance: ec2.CfnInstance;
  public readonly dataVolume: ec2.Volume;
  public readonly dataVolumeAttachment: ec2.CfnVolumeAttachment;
  public readonly eipAssociation: ec2.CfnEIPAssociation;

  constructor(scope: Construct, id: string, props: ComputeConstructProps) {
    super(scope, id);

    const { config, vpc, securityGroup, eipAllocationId, hostedZoneId, primaryBuckets } = props;
    const publicSubnet = vpc.publicSubnets[0];

    this.role = new iam.Role(this, 'InstanceRole', {
      roleName: 'EC2-VixygreyServer-Role',
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description:
        'Least-privilege EC2 instance profile for vixygrey-server (explicit S3 version-purge deny, zero Bedrock access)',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });

    const bucketArns = primaryBuckets.map((b) => b.bucketArn);
    const bucketObjectArns = primaryBuckets.map((b) => `${b.bucketArn}/*`);

    // Primary S3 buckets R/W (zero permissions on us-east-2 photo replica bucket)
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PrimaryS3ObjectRw',
        effect: iam.Effect.ALLOW,
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload'],
        resources: bucketObjectArns,
      }),
    );

    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PrimaryS3BucketList',
        effect: iam.Effect.ALLOW,
        actions: ['s3:ListBucket', 's3:ListBucketMultipartUploads', 's3:GetBucketLocation'],
        resources: bucketArns,
      }),
    );

    // Explicit Deny preventing a compromised host from purging versioned objects or disabling versioning
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ExplicitDenyS3VersionAndBucketDestruction',
        effect: iam.Effect.DENY,
        actions: [
          's3:DeleteObjectVersion',
          's3:PutBucketVersioning',
          's3:PutLifecycleConfiguration',
          's3:PutBucketPolicy',
          's3:DeleteBucket',
        ],
        resources: [...bucketArns, ...bucketObjectArns],
      }),
    );

    // Dual-ARN SSM grant required by AWS IAM for ssm:GetParametersByPath --path /vixygrey-server
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSelfhostSsmParameters',
        effect: iam.Effect.ALLOW,
        actions: ['ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath'],
        resources: [
          `arn:aws:ssm:${config.awsRegion}:${config.accountId}:parameter${SSM_PREFIX}`,
          `arn:aws:ssm:${config.awsRegion}:${config.accountId}:parameter${SSM_PREFIX}/*`,
        ],
      }),
    );

    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DecryptSsmSecureStrings',
        effect: iam.Effect.ALLOW,
        actions: ['kms:Decrypt'],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'kms:ViaService': `ssm.${config.awsRegion}.amazonaws.com`,
          },
        },
      }),
    );

    // Condition-scoped Route 53 ACME DNS-01 (_acme-challenge.* TXT only, ADR-0002)
    for (const stmt of buildAcmeDns01Statements(hostedZoneId)) {
      this.role.addToPolicy(stmt);
    }

    // CloudWatch custom heartbeat & disk metrics scoped strictly to VixygreyServer namespace
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PublishSelfhostCloudWatchMetrics',
        effect: iam.Effect.ALLOW,
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'cloudwatch:namespace': CLOUDWATCH_NAMESPACE,
          },
        },
      }),
    );

    const userData = ec2.UserData.custom(CONSTANT_USER_DATA_SCRIPT);

    this.launchTemplate = new ec2.LaunchTemplate(this, 'LaunchTemplate', {
      launchTemplateName: `${PROJECT_NAME}-lt`,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MEDIUM),
      machineImage: ec2.MachineImage.fromSsmParameter(UBUNTU_2404_ARM64_AMI_SSM_PARAM, {
        os: ec2.OperatingSystemType.LINUX,
      }),
      securityGroup,
      role: this.role,
      userData,
      requireImdsv2: true,
      httpPutResponseHopLimit: 2,
      cpuCredits: ec2.CpuCredits.UNLIMITED,
      detailedMonitoring: false,
      blockDevices: [
        {
          deviceName: '/dev/sda1',
          volume: ec2.BlockDeviceVolume.ebs(20, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            deleteOnTermination: true,
          }),
        },
      ],
    });

    // Standalone retained 40 GB encrypted gp3 data volume mounted at /srv (ADR-0008).
    // Lives independently of the instance so OS rebuilds reattach existing state.
    this.dataVolume = new ec2.Volume(this, 'SrvDataVolume', {
      availabilityZone: publicSubnet.availabilityZone,
      size: cdk.Size.gibibytes(40),
      volumeType: ec2.EbsDeviceVolumeType.GP3,
      encrypted: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    cdk.Tags.of(this.dataVolume).add('Name', `${PROJECT_NAME}-srv`);
    cdk.Tags.of(this.dataVolume).add('DlmSnapshot', 'daily');

    this.instance = new ec2.CfnInstance(this, 'Instance', {
      availabilityZone: publicSubnet.availabilityZone,
      subnetId: publicSubnet.subnetId,
      launchTemplate: {
        launchTemplateId: this.launchTemplate.launchTemplateId,
        version: this.launchTemplate.versionNumber,
      },
      tags: [
        { key: 'Name', value: PROJECT_NAME },
        { key: 'Project', value: PROJECT_NAME },
      ],
    });

    this.dataVolumeAttachment = new ec2.CfnVolumeAttachment(this, 'SrvVolumeAttachment', {
      device: '/dev/sdf',
      instanceId: this.instance.ref,
      volumeId: this.dataVolume.volumeId,
    });

    this.eipAssociation = new ec2.CfnEIPAssociation(this, 'ElasticIpAssociation', {
      allocationId: eipAllocationId,
      instanceId: this.instance.ref,
    });
  }
}
