<img src="assets/wychhollow-social.png" alt="Wychhollow: a hidden hollow for mail, photos, git, and DNS" width="960">

# Wychhollow

Wychhollow is my personal cloud, tucked into a hollow most of the internet will never find. One AWS Graviton host named `wych` is designed to keep my mail, photos, git, and DNS, along with the small things that used to live with Google, Feedly, and Pocket. **AWS CDK (TypeScript)** raises every cloud resource, and a **NixOS flake** (`nixos-26.11`) defines the host down to the last unit file.

Only mail and push notifications will answer at the edge of the wood. Everything else will wait behind WireGuard, under hostnames with no public DNS records at all. Secrets are kept out of Git and out of the Nix store, and backups run every night.

> **Status: the hollow is mapped but not yet built.** Architecture and specifications are complete through `ADR-0021`; most implementation phases below are still open. Implementation details live in [`specs/design.md`](./specs/design.md), acceptance criteria in [`specs/requirements.md`](./specs/requirements.md), phased work in [`specs/tasks.md`](./specs/tasks.md), and decisions in [`specs/adr/README.md`](./specs/adr/README.md). The long-form story is in [`OVERVIEW.md`](./OVERVIEW.md).

---

## What lives in the hollow

| Replaces | With | Exposure | Hostname / Endpoint |
|---|---|---|---|
| Gmail, Calendar, Contacts & Tasks | **Stalwart 1.x** (+ Amazon SES relay) | Public mail + VPN admin | `mail.<domain>` (`25/443/465/587/993`) |
| Pushover & Agent Pushes | **ntfy** (+ UnifiedPush, `alerts`, `digest`, `agents`) | Public HTTPS | `ntfy.<domain>` |
| Private Git, Vault, Dotfiles & Passwords | **soft-serve** (secrets repo, Obsidian vault, `chezmoi`, private repos) | **VPN only** | `git.<domain>` (`10.8.0.1:22` SSH + HTTPS Git) |
| Google Photos | **Ente** (`museum` API only, E2EE on S3 + `us-east-2` replica) | **VPN only** | `photos-api.<domain>` |
| Feedly | **Miniflux** (native, Fever & Google Reader APIs) | **VPN only** | `rss.<domain>` |
| Shell History Sync | **Atuin** (client-side E2EE) | **VPN only** | `atuin.<domain>` |
| Google Drive & Cold Archives | **S3 + `rclone crypt`** direct from devices (no file server on EC2) | Direct HTTPS to AWS S3 | `<bucket-prefix>-drive` (+ `us-east-2` replica) & `-archive` (Deep Archive + Object Lock) |
| Pocket / Bookmarks | **Obsidian vault** (synced over `soft-serve`; no server app) | **VPN only** | `git.<domain>` |
| VPN + Ad-Blocking DNS | **WireGuard** + **Blocky** (split-horizon DoH) | UDP `51820` / VPN `10.8.0.1:53` | `10.8.0.1` |
| Hosted AI Coding Tools | **Amazon Bedrock** directly from desktop (IAM Identity Center) | Direct HTTPS to AWS | — |

## How the hollow is built

A Graviton `t4g.medium` named **`wych`** runs a private flake-built **NixOS** (`nixos-26.11`) AMI in a single-AZ NAT-less VPC behind a retained Elastic IP in `us-west-2`. The internet-facing Security Group and declarative `nftables` allow only 6 ports: mail (`25`, `465`, `587`, `993`), HTTPS (`443` TCP only for `mail.` public paths and `ntfy.`), and WireGuard (`51820/udp`). Public TCP `22` and `80` are closed; Caddy obtains a wildcard `*.<domain>` certificate via Route 53 DNS-01 (keeping internal service names out of Certificate Transparency logs), and Stalwart obtains its own DNS-01 certificate for `mail.<domain>`. Every personal sync service (`soft-serve`, Miniflux, Ente API, Atuin, Blocky, and host `sshd` on `10.8.0.1:2222`) is strictly VPN-only. All 9 services run as native systemd-sandboxed NixOS modules (`<= 4.0` exposure score, ~1.3 GB total RAM budget) with zero OCI containers, styled in **Dracula-Sakura** from a pinned `vixygrey-linux-setup` `theme/palette.json` flake input. CI builds and signs closures into a private S3 Nix cache and activates them via SSM `Selfhost-Switch`; the host never builds its own config. Nightly `rustic` backups (verified weekly by `restic`), DLM EBS snapshots, Route 53 health checks, CloudWatch alarms, and a weekly `wych digest` cover operations.

See [`OVERVIEW.md §3`](./OVERVIEW.md#3-architecture-at-a-glance) for the architecture diagram.

## Where things are buried

The target layout, filled in across Phase 0.5 and Phase 3.5:

```text
flake.nix / flake.lock   NixOS host flake (nixos-26.11 + vixygrey-linux-setup palette input)
nix/                     Declarative wych modules, services, theme, backup, and overlays
agent/                   Unified Rust host binary `wych` (secrets, digest, motd; rustls-only)
cdk/                     AWS CDK TypeScript app (VPC, S3 + replicas + nix-cache, OIDC deploy, DNS/SES, health checks, budgets)
clients/                 Desktop and mobile protocol references and rclone crypt examples (keys stay in gitignored .secrets/)
scripts/                 WireGuard keygen, SSM secret seeding, privacy checks, post-deploy verification
specs/                   Normative design, requirements, phased tasks, and ADRs (ADR-0001 to ADR-0021)
docs/                    Operational runbooks (deploy, rollback, restore, crypt/Atuin escrow, git migration, lost device)
```

## Wards

The wards are ordinary controls, applied without exception.

- **Public edge (6 ports only):** TCP `25`, `443`, `465`, `587`, `993` and UDP `51820`. No public TCP `22` or `80`.
- **VPN-only personal plane:** `soft-serve` (`10.8.0.1:22` + HTTPS Git), host `sshd` (`10.8.0.1:2222`), Blocky DNS (`10.8.0.1:53`), Miniflux, Ente API, Atuin, and all admin paths. VPN-only hostnames have zero public Route 53 records and do not appear in CT logs.
- **Zero secrets in Git or `/nix/store`:** No `sops-nix` or `agenix`. Server secrets live in AWS SSM Parameter Store (`/wychhollow/secrets/*`, isolated from CI-writable `/wychhollow/deploy/*`) and materialize onto tmpfs `/run/secrets` (`0400`) via `wych secrets`.
- **Zero-knowledge client data:** Passwords/secrets, `rclone crypt` files/archives, Ente photos, and Atuin shell history are end-to-end encrypted on client devices; `wych` has zero IAM access to the drive or archive buckets.
- **Immutable backup safety:** S3 buckets are versioned with explicit `Deny` on version deletion for the EC2 role; `<bucket-prefix>-archive` enforces 1-year S3 Object Lock (`GOVERNANCE`); photos and drive replicate cross-region to `us-east-2` with delete-marker replication off.
- **Controlled pull deploys:** `system.autoUpgrade` is disabled. Weekly `flake.lock` PRs build on ARM64 CI runners, push signed closures to `<bucket-prefix>-nix-cache`, and switch via branch-locked GitHub OIDC + `Selfhost-Switch` with 10-generation rollback.

## What the wards can't keep out

Wychhollow is one host, kept by one person. Its limits are stated up front:

- **Single host / single AZ:** Recovery relies on nightly `rustic` backups (RPO <= 24 h, RTO <= 2 h), DLM snapshots, S3 versioning, and `us-east-2` replicas, not automatic multi-AZ failover.
- **VPN dependency:** Git sync (secrets, Obsidian vault, `chezmoi`), Ente uploads, Miniflux, and Atuin require WireGuard up; when disconnected, clients fail cleanly and retry without public fallback.
- **Client key custody:** Losing `rclone crypt` passwords, the Atuin encryption key, or the secret manager master key permanently locks that data. Keep all client keys and the `rustic`/`restic` repository password in offline escrow (`docs/runbooks/crypt-key-escrow.md`).
- **Manual one-time AWS steps:** Initial `rustic`/`restic` repository initialization, SES production access, Bedrock Anthropic model access, and verifying the AWS AI Cost Budget stay manual by design.

## The tithe

Roughly **$45–52/month** at `us-west-2` on-demand prices for the base stack (`t4g.medium`, 30 GB root + 40 GB `/srv`, EIP, S3 primary + `us-east-2` photo/drive replicas, Route 53 + health checks), plus Bedrock usage. A Phase 5 7-day sizing check evaluates whether peak usage leaves `>= 40%` headroom to downsize to `t4g.small`. See [`OVERVIEW.md §15`](./OVERVIEW.md#15-capacity--cost).

## The path through the woods

- [x] **Phase 0:** Decisions settled, `ADR-0001`–`ADR-0021`, `requirements.md`, `design.md`, and `tasks.md` complete
- [x] **Phase 0.5 (Guardrails):** CI (`gitleaks`, privacy check, conventional commits, CDK, Rust, markdown), pre-commit hooks, Renovate
- [ ] **Phase 0.5 (NixOS Foundation):** `flake.nix` (`nixos-26.11` + `vixygrey-linux-setup` palette), CDK `NixCacheConstruct` & `DeployConstruct` (OIDC + `Selfhost-Switch`), custom AMI workflow, rollback test
- [ ] **Phase 1 / 3.5 (CDK & Native Services Cutover):** 6-port SG, public-only Route 53 A records, Route 53 health checks, `-drive`/`-archive` + replicas, Identity Center `DriveSync`/`ArchiveWrite`, `wych` crate (`secrets`/`digest`/`motd`), native `blocky`/`caddy` wildcard DNS-01/`soft-serve` + hooks/`ntfy`/`stalwart` 1.x + VTODO/`postgresql_16`/`miniflux`/`atuin`/`backup.nix`, Dracula-Sakura theme
- [ ] **Phase 4:** Native Ente API-only (`photos-api.`) on shared PostgreSQL + S3, `ADR-0003` IMDS & desktop CORS checks
- [ ] **Phase 5:** Health timers, client docs, runbooks, `verify.sh`, staging & production cutover, mandatory restore/`bisync`/Deep Archive drills, 7-day `t4g.small` sizing measurement

## What the hollow will not hold

High availability, collaborative office documents, CI runners on this host, web photo galleries, third-party file sharing, anonymity-grade VPN, and any regulated (PHI/PCI) data.

## License

MIT. See [`LICENSE`](./LICENSE).

<p align="center">🍄</p>
