import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { PROJECT_NAME } from '../props';

export interface NetworkingConstructProps {
  readonly vpcCidr?: string;
  readonly availabilityZone?: string;
}
const PUBLIC_INGRESS_RULES: ReadonlyArray<{
  readonly port: number;
  readonly protocol: 'tcp' | 'udp';
  readonly description: string;
}> = [
  { port: 22, protocol: 'tcp', description: 'Forgejo Git SSH' },
  { port: 25, protocol: 'tcp', description: 'Stalwart Inbound SMTP' },
  { port: 80, protocol: 'tcp', description: 'Caddy HTTP / ACME' },
  { port: 443, protocol: 'tcp', description: 'Caddy HTTPS (TCP only)' },
  { port: 465, protocol: 'tcp', description: 'Stalwart SMTPS Submission' },
  { port: 587, protocol: 'tcp', description: 'Stalwart STARTTLS Submission' },
  { port: 993, protocol: 'tcp', description: 'Stalwart IMAPS' },
  { port: 51820, protocol: 'udp', description: 'WireGuard VPN' },
];

export class NetworkingConstruct extends Construct {
  public readonly vpc: ec2.Vpc;
  public readonly s3GatewayEndpoint: ec2.GatewayVpcEndpoint;
  public readonly securityGroup: ec2.SecurityGroup;
  public readonly eip: ec2.CfnEIP;

  constructor(scope: Construct, id: string, props: NetworkingConstructProps = {}) {
    super(scope, id);
    const vpcCidr = props.vpcCidr ?? '10.42.0.0/24';
    const az = props.availabilityZone ?? `${cdk.Stack.of(this).region}a`;

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: `${PROJECT_NAME}-vpc`,
      ipAddresses: ec2.IpAddresses.cidr(vpcCidr),
      availabilityZones: [az],
      natGateways: 0,
      enableDnsHostnames: true,
      enableDnsSupport: true,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
      ],
    });

    this.s3GatewayEndpoint = this.vpc.addGatewayEndpoint('S3GatewayEndpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
    });

    this.securityGroup = new ec2.SecurityGroup(this, 'PublicEdgeSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: `${PROJECT_NAME}-edge-sg`,
      description: 'Public edge security group for vixygrey-server (IPv4 only, 8 allowed ports)',
      allowAllOutbound: true,
      allowAllIpv6Outbound: false,
    });

    for (const rule of PUBLIC_INGRESS_RULES) {
      const port = rule.protocol === 'tcp' ? ec2.Port.tcp(rule.port) : ec2.Port.udp(rule.port);
      this.securityGroup.addIngressRule(ec2.Peer.anyIpv4(), port, rule.description);
    }

    cdk.Validations.of(this.securityGroup).acknowledge({
      id: 'CloudFormation-Validate::W2508',
      reason:
        'ADR-0007: Public TCP 22 routes strictly to rootless Forgejo Git SSH (key-only, nftables rate-limited); host sshd listens exclusively on WireGuard 10.8.0.1:22.',
    });
    this.eip = new ec2.CfnEIP(this, 'ElasticIp', {
      domain: 'vpc',
      tags: [
        { key: 'Name', value: `${PROJECT_NAME}-eip` },
        { key: 'Project', value: PROJECT_NAME },
      ],
    });
    this.eip.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
  }
}
