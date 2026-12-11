import { Match, Template } from 'aws-cdk-lib/assertions';
import { loadConfig } from '../lib/props';
import { SelfhostStack } from '../lib/selfhost-stack';
import { createTestApp } from './test-helpers';

function synthMainTemplate(): Template {
  const app = createTestApp();
  const config = loadConfig('config.example.json');
  const stack = new SelfhostStack(app, 'VixygreyServerStack', {
    env: { account: config.accountId, region: config.awsRegion },
    config,
  });
  return Template.fromStack(stack);
}
describe('NetworkingConstruct', () => {
  const template = synthMainTemplate();

  test('creates a single-AZ IPv4-only /24 VPC with zero NAT gateways and zero IPv6 CIDRs', () => {
    template.resourceCountIs('AWS::EC2::VPC', 1);
    template.hasResourceProperties('AWS::EC2::VPC', {
      CidrBlock: '10.42.0.0/24',
      EnableDnsHostnames: true,
      EnableDnsSupport: true,
    });
    template.resourceCountIs('AWS::EC2::Subnet', 1);
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    template.resourceCountIs('AWS::EC2::VPCCidrBlock', 0);
  });

  test('attaches an S3 Gateway VPC Endpoint to the public route table', () => {
    template.resourceCountIs('AWS::EC2::VPCEndpoint', 1);
    template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
      VpcEndpointType: 'Gateway',
      ServiceName: {
        'Fn::Join': ['', ['com.amazonaws.', { Ref: 'AWS::Region' }, '.s3']],
      },
      RouteTableIds: [{ Ref: Match.stringLikeRegexp('PublicSubnet1RouteTable') }],
    });
  });

  test('allocates a retained VPC Elastic IP', () => {
    template.resourceCountIs('AWS::EC2::EIP', 1);
    template.hasResource('AWS::EC2::EIP', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        Domain: 'vpc',
      },
    });
  });

  test('configures public edge Security Group with exactly 6 IPv4 ingress rules (no TCP 22 or TCP 80) and zero IPv6 rules', () => {
    template.resourceCountIs('AWS::EC2::SecurityGroup', 1);
    const sgs = template.findResources('AWS::EC2::SecurityGroup');
    const sgProps = Object.values(sgs)[0].Properties as {
      SecurityGroupIngress: Array<{
        IpProtocol: string;
        FromPort: number;
        ToPort: number;
        CidrIp?: string;
        CidrIpv6?: string;
      }>;
      SecurityGroupEgress: Array<{
        IpProtocol: string;
        CidrIp?: string;
        CidrIpv6?: string;
      }>;
    };

    expect(sgProps.SecurityGroupIngress).toHaveLength(6);

    const actualRules = sgProps.SecurityGroupIngress.map(
      (r) => `${r.IpProtocol}:${r.FromPort}-${r.ToPort}:${r.CidrIp ?? r.CidrIpv6}`,
    ).sort();

    expect(actualRules).toEqual(
      [
        'tcp:25-25:0.0.0.0/0',
        'tcp:443-443:0.0.0.0/0',
        'tcp:465-465:0.0.0.0/0',
        'tcp:587-587:0.0.0.0/0',
        'tcp:993-993:0.0.0.0/0',
        'udp:51820-51820:0.0.0.0/0',
      ].sort(),
    );

    expect(actualRules).not.toContain('tcp:22-22:0.0.0.0/0');
    expect(actualRules).not.toContain('tcp:80-80:0.0.0.0/0');

    // Explicitly verify zero IPv6 rules (ADR-0006)
    for (const rule of sgProps.SecurityGroupIngress) {
      expect(rule.CidrIpv6).toBeUndefined();
      expect(rule.CidrIp).toBe('0.0.0.0/0');
    }
    for (const egress of sgProps.SecurityGroupEgress) {
      expect(egress.CidrIpv6).toBeUndefined();
    }
  });
});
