import * as cdk from 'aws-cdk-lib';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ses from 'aws-cdk-lib/aws-ses';
import { Construct } from 'constructs';
import { SelfhostConfig } from '../props';

export interface DnsMailConstructProps {
  readonly config: SelfhostConfig;
  readonly elasticIpAddress: string;
}

export class DnsMailConstruct extends Construct {
  public readonly hostedZone: route53.IHostedZone;
  public readonly serviceARecords: readonly route53.ARecord[];
  public readonly emailIdentity?: ses.EmailIdentity;

  constructor(scope: Construct, id: string, props: DnsMailConstructProps) {
    super(scope, id);

    const { config, elasticIpAddress } = props;
    const ttl = cdk.Duration.seconds(300);

    this.hostedZone = route53.HostedZone.fromLookup(this, 'HostedZone', {
      domainName: config.domainName,
    });

    // Publish Route 53 public A records strictly for exposure === 'public' hostnames (ADR-0021).
    // VPN-only hostnames (git, rss, photos-api, atuin) exist exclusively in Blocky split-horizon DNS.
    this.serviceARecords = config.serviceHostnames
      .filter((entry) => entry.exposure === 'public')
      .map((entry) => {
        const logicalId = `ARecord${entry.name.replace(/[^a-zA-Z0-9]/g, 'Dash')}`;
        return new route53.ARecord(this, logicalId, {
          zone: this.hostedZone,
          recordName: entry.name,
          ttl,
          target: route53.RecordTarget.fromIpAddresses(elasticIpAddress),
        });
      });

    // Phase 2: Mail DNS records (MX, SPF, DMARC, SRV) and Amazon SES EmailIdentity (Easy DKIM + MAIL FROM).
    if (config.enableMailDnsRecords) {
      const mailFqdn = `mail.${config.domainName}`;

      new route53.MxRecord(this, 'ApexMxRecord', {
        zone: this.hostedZone,
        ttl,
        values: [{ priority: 10, hostName: mailFqdn }],
      });

      new route53.TxtRecord(this, 'ApexSpfRecord', {
        zone: this.hostedZone,
        ttl,
        values: ['v=spf1 include:amazonses.com -all'],
      });

      new route53.TxtRecord(this, 'DmarcRecord', {
        zone: this.hostedZone,
        recordName: '_dmarc',
        ttl,
        values: [
          `v=DMARC1; p=${config.dmarcPolicy}; rua=mailto:dmarc@${config.domainName}; adkim=s; aspf=r`,
        ],
      });

      const srvDefs: ReadonlyArray<{ id: string; recordName: string; port: number }> = [
        { id: 'CalDavSrvRecord', recordName: '_caldavs._tcp', port: 443 },
        { id: 'CardDavSrvRecord', recordName: '_carddavs._tcp', port: 443 },
        { id: 'ImapsSrvRecord', recordName: '_imaps._tcp', port: 993 },
        { id: 'SubmissionsSrvRecord', recordName: '_submissions._tcp', port: 465 },
      ];

      for (const srv of srvDefs) {
        new route53.SrvRecord(this, srv.id, {
          zone: this.hostedZone,
          recordName: srv.recordName,
          ttl,
          values: [{ priority: 0, weight: 1, port: srv.port, hostName: mailFqdn }],
        });
      }

      // Auto-publishes 3 RSA-2048 Easy DKIM CNAME records plus bounce.<domain> MX and SPF TXT records.
      this.emailIdentity = new ses.EmailIdentity(this, 'SesEmailIdentity', {
        identity: ses.Identity.publicHostedZone(this.hostedZone),
        dkimIdentity: ses.DkimIdentity.easyDkim(ses.EasyDkimSigningKeyLength.RSA_2048_BIT),
        mailFromDomain: `bounce.${config.domainName}`,
        mailFromBehaviorOnMxFailure: ses.MailFromBehaviorOnMxFailure.USE_DEFAULT_VALUE,
      });
    }
  }
}
