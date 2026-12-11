import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';
import { PROJECT_NAME } from '../props';

export interface NetworkingConstructProps {
  readonly vpcCidr?: string;
  readonly availabilityZone?: string;
}

// 6-port IPv4-only public edge (ADR-0006, ADR-0021).
// TCP 22 (Git SSH -> VPN-only soft-serve) and TCP 80 (ACME DNS-01 only) are intentionally closed.
const PUBLIC_INGRESS_RULES: ReadonlyArray<{
  readonly port: number;
  readonly protocol: 'tcp' | 'udp';
  readonly description: string;
}> = [
  { port: 25, protocol: 'tcp', description: 'Stalwart Inbound SMTP' },
  { port: 443, protocol: 'tcp', description: 'Caddy HTTPS public edge (mail and ntfy)' },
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
      description: 'Public edge security group for vesperine (IPv4 only, 6 allowed ports)',
      allowAllOutbound: true,
      allowAllIpv6Outbound: false,
    });

    for (const rule of PUBLIC_INGRESS_RULES) {
      const port = rule.protocol === 'tcp' ? ec2.Port.tcp(rule.port) : ec2.Port.udp(rule.port);
      this.securityGroup.addIngressRule(ec2.Peer.anyIpv4(), port, rule.description);
    }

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
