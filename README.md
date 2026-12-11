# selfhost-gateway

**A single-host, infrastructure-as-code replacement for commercial cloud services, running on AWS.**
It covers mail, calendar, contacts, files, photos, Git, passwords, push notifications, RSS, bookmarks, private DNS and a VPN on one hardened Graviton instance, all provisioned with AWS CDK (TypeScript) and run as Podman Quadlets.

> ⚠️ **Status: design phase.** The architecture is in [`OVERVIEW.md`](./OVERVIEW.md). The code layout below is the target, not the current state.
>
> *`selfhost-gateway` is a working name.*

---

## What you get

| Replaces | With | Hostname |
|---|---|---|
| Gmail, Google Calendar & Contacts | Stalwart (+ Amazon SES relay) | `mail.<domain>` |
| GitHub | Forgejo (LTS) | `git.<domain>` |
| Google Drive | SFTPGo on S3 | `files.<domain>` |
| Google Photos | Ente (end-to-end encrypted) on S3 | `photos.` / `albums.` / `photos-api.<domain>` |
| Bitwarden | Your own Git-synced secret manager, synced through Forgejo | `git.<domain>` |
| Pushover | ntfy (+ UnifiedPush) | `ntfy.<domain>` |
| Feedly | FreshRSS | `rss.<domain>` |
| Bookmarking | Linkding | `links.<domain>` |
| VPN + ad-blocking DNS | WireGuard + Blocky | VPN only |
| Device sync | Syncthing | VPN only |
| Hosted AI coding tools | Amazon Bedrock from your desktop | — |

## Architecture in one paragraph

A `t4g.medium` running Ubuntu 24.04 in **us-west-2** sits in a NAT-less single-subnet VPC behind an Elastic IP. Caddy terminates TLS for the web apps; Stalwart serves mail ports directly and relays outbound mail through SES. Files, photos and mail bodies live in versioned, private S3 buckets reached via the instance profile, with photos replicated to us-east-2; everything else lives on an encrypted `/srv` data volume that restic backs up to S3 every night. SSH, DNS, sync and every admin UI are reachable **only over WireGuard**. Split-horizon DNS, a host nftables policy, bind addresses and Caddy matchers enforce that together. AWS-side alarms watch the host; ntfy carries day-to-day app alerts.

See [`OVERVIEW.md §3`](./OVERVIEW.md#3-architecture-at-a-glance) for the diagram.

## Repository layout

```
cdk/        AWS CDK app (networking, storage, compute, dns-mail, secrets, monitoring, budgets)
host/       Config bundle shipped to the instance: bootstrap.sh, Quadlets, app configs, nftables, timers
clients/    Desktop and mobile client configuration examples
scripts/    Key generation, SSM secret seeding, post-deploy verification
specs/      Architecture decision records (ADRs)
docs/       Runbooks (deploy, SES production access, restore, upgrades, secret rotation)
```

## Prerequisites

- AWS account with IAM Identity Center and MFA; `cdk bootstrap` run for the target account/region
- A **Route 53 public hosted zone** for your domain
- Node.js LTS, AWS CDK v2, AWS CLI v2
- `wireguard-tools` and `restic` locally (key generation and restore drills)
- Choose a region that offers Graviton, SES and the Bedrock models you want

## Quick start

> These steps describe the intended workflow; they will run once the implementation lands.

```bash
# 1. Configure
cp cdk/config.example.json cdk/config.json   # domainName, awsRegion=us-west-2, sesRegion, replicaRegion=us-east-2, alertEmail, vpnPeers, bedrockRegions

# 2. Generate keys and seed secrets (stored as SSM SecureStrings, never in git)
./scripts/gen-wireguard.sh
./scripts/seed-secrets.sh

# 3. Deploy
cd cdk && npm ci && npx cdk deploy --all     # main stack (us-west-2) + photo replica stack (us-east-2)

# 4. Manual one-time steps (see docs/runbooks/deploy.md)
#    - SES production access request
#    - SES SMTP credentials for Stalwart (if not automated)
#    - Bedrock model access / Anthropic first-use form
#    - Create app admin accounts, then disable signups

# 5. Connect a WireGuard peer, then verify
./scripts/verify.sh
```

Config changes under `host/` deploy with `cdk deploy` plus a re-run of `bootstrap.sh`; the instance isn't replaced.

## Security model (summary)

- **Public:** ports 22 (Forgejo Git only), 25, 80, 443, 465, 587, 993/tcp and 51820/udp, nothing else.
- **VPN-only:** SSH, DNS, Syncthing, and every admin UI and API path.
- **No long-lived AWS keys** on the server except two documented, single-purpose IAM users (SES SMTP and possibly Ente S3), whose secrets live in SSM.
- **Passwords never touch the server in plaintext:** your secret manager encrypts on each device and syncs ciphertext through a private Forgejo repo.
- **Backups can't be purged from the host:** buckets are versioned, and the instance role is explicitly denied version deletion.
- **Updates:** unattended OS security updates with a scheduled reboot window; container patch updates within pinned major versions; major upgrades by hand.

Details: [`OVERVIEW.md §5, §8`](./OVERVIEW.md#5-network--access-model).

## Backups & recovery

- Nightly at 03:15 UTC: application-consistent dumps of every database, then a restic snapshot to S3 (7 daily / 4 weekly / 6 monthly).
- S3 versioning (30 days) on drive, photos and backup buckets.
- Targets: **RPO 24 h, RTO ≤ 2 h.** A restore drill runs quarterly.
- WireGuard keys are restored, not regenerated, so clients reconnect without changes.

Procedure: [`docs/runbooks/restore.md`](./docs/runbooks/restore.md) *(to be written)*.

## Cost

Roughly **$45–50/month** at us-west-2 on-demand prices for the base stack, plus Bedrock usage. A Compute Savings Plan cuts the compute portion. Budgets alert on spend and on approaching the 100 GB/month free data-transfer allowance. See [`OVERVIEW.md §15`](./OVERVIEW.md#15-capacity--cost).

## Roadmap

- [x] **Phase 0a:** Decisions D1–D14 settled ([`OVERVIEW.md §18`](./OVERVIEW.md#18-decisions))
- [x] **Phase 0b:** ADRs written ([`specs/adr/`](./specs/adr/README.md))
- [ ] **Phase 1:** CDK stack plus host bootstrap; WireGuard, Blocky, Caddy, Forgejo (secrets sync), ntfy
- [ ] **Phase 2:** Stalwart + SES, DNS/mail authentication, SES production access
- [ ] **Phase 3:** SFTPGo, FreshRSS, Linkding, Syncthing
- [ ] **Phase 4:** Ente (museum, web, Postgres) on S3
- [ ] **Phase 5:** Backups, alarms, restore drill, `verify.sh` green
- [ ] **Later:** home exit node (residential egress for roaming devices), MTA-STS/TLS-RPT, Forgejo Actions runner off-host, optional IPv6

## Non-goals

High availability, collaborative office documents, CI runners on this host, anonymity-grade VPN, and any regulated (PHI/PCI) data.

## License

MIT. See [`LICENSE`](./LICENSE).
