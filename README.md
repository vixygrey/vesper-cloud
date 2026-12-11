# vixygrey-server

**Self-hosted personal cloud and privacy gateway on AWS Graviton, provisioned with CDK and Podman Quadlets.**
It covers mail, calendar, contacts, files, photos, Git, passwords, push notifications, RSS, bookmarks, private DNS, and a VPN on one hardened Graviton instance, provisioned with AWS CDK (TypeScript) and run exclusively as rootful Podman Quadlets.

> **Status: specification phase complete, moving into CI and Phase 1 implementation.** Normative specifications live in [`specs/design.md`](./specs/design.md), [`specs/requirements.md`](./specs/requirements.md), [`specs/tasks.md`](./specs/tasks.md), and [`specs/adr/`](./specs/adr/README.md). High-level architecture narrative is in [`OVERVIEW.md`](./OVERVIEW.md).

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
clients/    Desktop and mobile protocol reference examples (real WireGuard configs live in gitignored `.secrets/clients/`)
scripts/    Key generation, SSM secret seeding, host deploy, privacy checks, post-deploy verification
specs/      Normative requirements, technical design, phased tasks, and ADRs (`ADR-0001`–`ADR-0017`)
docs/       Runbooks (deploy, SES production access, restore, instance replacement, lost device, upgrades, secret rotation)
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
# 1. Configure (copy sanitized example; cdk/config.json is gitignored)
cp cdk/config.example.json cdk/config.json   # accountId, domainName, bucketPrefix, awsRegion=us-west-2, replicaRegion=us-east-2, alertEmail, serviceHostnames, vpnPeers, bedrockRegions

# 2. Generate keys into .secrets/ and seed SSM SecureStrings under /vixygrey-server/*
./scripts/gen-wireguard.sh
./scripts/seed-secrets.sh

# 3. Deploy stacks (us-west-2 main stack + us-east-2 photo replica stack)
cd cdk && npm ci && npx cdk deploy --all

# 4. Manual one-time steps (see docs/runbooks/deploy.md)
#    - Initialize restic repository (one-time restic init)
#    - Verify AWS AI Cost Budget (covering Anthropic Bedrock Marketplace spend)
#    - SES production access request
#    - Bedrock model access / Anthropic first-use form
#    - Lock signups and configure secrets repo deploy keys + branch protection

# 5. Connect a WireGuard peer, then verify
./scripts/verify.sh
```

Config changes under `host/` deploy via `./scripts/deploy-host.sh` (`cdk deploy` updates the SSM bundle URI, then SSM Run Command runs `bootstrap.sh`); UserData stays constant so the instance isn't replaced.

## Security model (summary)

- **Public:** ports 22 (Forgejo Git only), 25, 80, 443, 465, 587, 993/tcp and 51820/udp, nothing else.
- **VPN-only:** SSH, DNS, Syncthing, and every admin UI and API path.
- **No long-lived AWS keys** on the server except two documented, single-purpose IAM users (SES SMTP and possibly Ente S3), whose secrets live in SSM.
- **Passwords never touch the server in plaintext:** your secret manager encrypts on each device and syncs ciphertext through a private Forgejo repo.
- **Backups can't be purged from the host:** buckets are versioned, and the instance role is explicitly denied version deletion.
- **Updates:** unattended OS security updates with a 05:30 UTC reboot window; container images pinned to exact versions plus SHA256 digests and updated via Renovate Pull Requests (ADR-0017; `podman-auto-update` disabled).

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

- [x] **Phase 0:** Decisions D1–D14 settled, ADRs (`ADR-0001`–`ADR-0017`), `requirements.md`, `design.md`, and `tasks.md` written ([`specs/`](./specs/adr/README.md))
- [ ] **Phase 0.5:** GitHub Actions CI (`gitleaks`, privacy check, `shellcheck`, `nft`, `caddy validate`, Podman `quadlet -dryrun`, CDK tests), pre-commit hooks, and Renovate
- [ ] **Phase 1:** CDK core + Route 53 A records, host bootstrap, WireGuard, Blocky, Caddy, Forgejo rootless (secrets sync), ntfy 2.x, Phase-1 Forgejo restic backup
- [ ] **Phase 2:** Stalwart 1.x + SES, mail DNS authentication, SES production access
- [ ] **Phase 3:** SFTPGo, FreshRSS, Linkding, Syncthing 2.x
- [ ] **Phase 4:** Ente (`ghcr.io/ente/{server,web}`, Postgres) on S3
- [ ] **Phase 5:** Health timers, runbooks, `verify.sh` green, and mandatory go-live bare-metal restore drill
- [ ] **Later:** home exit node (residential egress for roaming devices), MTA-STS/TLS-RPT, Forgejo Actions runner off-host, optional IPv6

## Non-goals

High availability, collaborative office documents, CI runners on this host, anonymity-grade VPN, and any regulated (PHI/PCI) data.

## License

MIT. See [`LICENSE`](./LICENSE).
