# ADR-0021: Consolidate services, make everything but mail and ntfy VPN-only, add tasks, agent pushes, Atuin and weekly digest, and adopt Dracula-Sakura theme

- **Status:** Accepted
- **Date:** 2026-12-11
- **Decision ID:** - (supersedes D7, D14; amends ADR-0015, ADR-0019, ADR-0020)
- **Related:** ADR-0002, ADR-0007 *(superseded)*, ADR-0011, ADR-0013 *(amended)*, ADR-0014 *(superseded)*, ADR-0015 *(amended)*, ADR-0016, ADR-0017 *(amended)*, ADR-0018 *(C4 closed N/A)*, ADR-0019 *(amended)*, ADR-0020 *(amended)*; `FR-INFRA-003`, `FR-NET-003`, `FR-NET-004`, `FR-SVC-001`, `FR-SVC-004`, `FR-SVC-005`, `FR-SVC-006`, `FR-SVC-009`, `FR-OPS-001`, `FR-OPS-002`, `FR-THEME-001`, `NFR-RES-001`; SDS §1-§5; OVERVIEW §1-§18

## Context

Following the migration to a flake-defined NixOS host (`ADR-0020`) and zero-knowledge S3 file storage (`ADR-0019`), a service-by-service review identified major opportunities to shrink both the public attack surface and host memory footprint while better fitting the owner's actual workflow:

1. **Lighter native services & removals:** Forgejo (~384 MB + web UI) is heavier than needed when only private Git hosting over SSH/HTTPS is required; FreshRSS provides only a compatibility API rather than a native client API; Ente web apps (`photos.`, `albums.`) and Linkding are unused (bookmarks live in the Obsidian vault with a web clipper).
2. **Moving personal repos off GitHub:** The owner is moving the Obsidian vault and `chezmoi` dotfiles repository onto self-hosted Git alongside the encrypted secret manager repository.
3. **VPN-only by default:** Keeping only Mail (Stalwart) and UnifiedPush (`ntfy`) on the public internet eliminates public TCP `22` (SSH) and public TCP `80` (plain HTTP), shrinks public DNS records to just `mail.` and `ntfy.`, and hides internal service hostnames from Certificate Transparency logs via a wildcard DNS-01 certificate (`*.<domain>`).
4. **Operational additions & identity:** Adding CalDAV VTODO tasks (on existing Stalwart), a dedicated `agents` ntfy topic, self-hosted `Atuin` shell history sync, a weekly Markdown digest, Route 53 public endpoint health checks, and a unified **Dracula-Sakura** theme (`vesperine`) generated from `github:vixygrey/vixygrey-linux-setup`'s `theme/palette.json`.

Note on numbering: `ADR-0017` through `ADR-0020` were already accepted, so this decision is recorded as `ADR-0021`.

## Decision

### 1. Network Exposure & Public Surface Reduction

- **Public internet ports (Security Group + native `nftables`, 6 rules total):**
  - TCP `25` (inbound SMTP), `443` (reverse proxy: `mail.<domain>` public JMAP/DAV paths and `ntfy.<domain>` only), `465` & `587` (SMTP submission), `993` (IMAPS), and UDP `51820` (WireGuard).
  - **Public TCP `22` is removed** (supersedes `ADR-0007` and `ADR-0014`).
  - **Public TCP `80` is removed.** All TLS certificates use ACME DNS-01 (`§2`). Verification notes: Thunderbird Autoconfig queries `https://autoconfig.<domain>/mail/config-v1.1.xml` first, and MTA-STS (RFC 8461) strictly mandates HTTPS. If a required mail client later demands plain HTTP autoconfig, reopen TCP `80` for `301` redirect only and record it in `## Outcome`.
- **VPN-only listeners (on `10.8.0.1`, resolved exclusively by Blocky split-horizon DNS):**
  - `git.<domain>` -> `10.8.0.1:22` (`soft-serve` SSH) and proxy `:443` (`soft-serve` HTTPS Git on `127.0.0.1:23232` for HTTPS-only clients such as Obsidian mobile Git).
  - `rss.<domain>` -> Miniflux (`127.0.0.1:8081`; Stalwart HTTP owns `127.0.0.1:8080`, enforced by `nix/lib/ports.nix`).
  - `photos-api.<domain>` -> Ente `museum` API only (`127.0.0.1:8082`).
  - `atuin.<domain>` -> Atuin sync server (`127.0.0.1:8888`).
  - `10.8.0.1:2222` -> **Host `sshd`** (admin only; moved off port `22` so `soft-serve` takes `10.8.0.1:22` cleanly).
  - `10.8.0.1:53` -> Blocky split-horizon DNS.
  - Admin paths on public hosts (`mail.`, `ntfy.`) remain gated by proxy `remote_ip 10.8.0.0/24` -> `404`.
- **DNS split:** Route 53 public A records are reduced to `mail` and `ntfy` only (plus MX, SPF, DKIM, DMARC, SRV, and `autoconfig` if needed on HTTPS). `git`, `rss`, `photos-api`, `files`, `photos`, `albums`, and `links` are removed from public Route 53. A single shared hostname list in config/Nix tagged `public` or `vpn` generates both Route 53 A records and Blocky split-horizon mappings.

### 2. Wildcard DNS-01 Certificates

- The reverse proxy (`services.caddy` with `pkgs.caddy.withPlugins` Route 53 DNS plugin or NixOS `security.acme` `dnsProvider = "route53"`, or Ferron if its PoC later passes with DNS-01) obtains a **wildcard `*.<domain>`** certificate (plus apex if needed) via ACME DNS-01 on Route 53, with `services.caddy.httpPort = null`.
- IAM uses the same condition-scoped Route 53 policy as Stalwart (`_acme-challenge.*` `TXT` records only).
- **Privacy benefit:** Certificate Transparency logs publish only `*.<domain>`, never individual service subdomains (`git.`, `rss.`, `photos-api.`, `atuin.`).
- Stalwart keeps its own Route 53 DNS-01 certificate for `mail.<domain>` (`ADR-0002`). Both certificates are monitored for expiry and reported in the weekly digest.

### 3. Service Consolidation (100% Native `nixos-26.11` Modules, Zero OCI Containers)

Verified directly against upstream `NixOS/nixpkgs` branch `nixos-26.11`:

- **`soft-serve` (`services.soft-serve`, `0.12.4`) replaces Forgejo:**
  - SSH binds `10.8.0.1:22`; HTTP binds `127.0.0.1:23232` (proxied at `git.<domain>` over VPN for token-authenticated HTTPS Git, supporting Obsidian mobile Git); `git.enabled = false` (git-daemon disabled); `anon_access = "no-access"`.
  - State (SQLite DB + bare repos) lives in `/srv/soft-serve` with pinned UID/GID.
  - Access model: owner is admin; **one `soft-serve` user per device**, added as a read-write collaborator **only** on the repos that device needs (e.g. phone gets secrets repo + Obsidian vault, not `chezmoi`).
  - **Repository protection:** flake-managed server-side `pre-receive` hook (tested in CI against a throwaway bare repo) rejects non-fast-forward updates and ref deletions on the default branch for the secrets repo, Obsidian vault, and `chezmoi` dotfiles repo. Optional per-repo allowlisted `post-receive` mirror hook to GitHub (off by default).
  - Welcome README in `soft-serve`'s `config` repo carries a small 🌙 banner and repo index.
  - Backups: `sqlite3 .backup` on the `soft-serve` SQLite DB + repo directories via nightly `rustic`.
  - All Forgejo units, `git.` web routes, Forgejo SMTP account/SSM parameters, and Forgejo admin rules are removed.
- **Ente API only (`services.ente`, VPN-only at `photos-api.<domain>`):**
  - Ente web apps, `photos.` and `albums.` hostnames, and web S3 CORS rules are removed.
  - `museum.yaml` sets API origin to `https://photos-api.<domain>`, drops `apps.public-albums` and web origins, and retains SMTP login codes via Stalwart.
  - **Desktop Electron CORS verification:** Ente's Electron desktop app performs direct presigned S3 PUT uploads (`ente/ente#1853`), which may require one narrow CORS rule on `<bucket-prefix>-ente-photos`. Verify in Phase 4 and record the exact finding in `## Outcome`.
- **Miniflux (`services.miniflux`, `2.3.6`, VPN-only at `rss.<domain>`) replaces FreshRSS:**
  - Uses its own database and role on the shared pinned `services.postgresql` (`postgresql_16`, Unix socket `/run/postgresql`), automatically included in nightly `pg_dumpall`.
  - Admin credentials loaded from `/run/secrets/miniflux-admin` (`adminCredentialsFile`).
  - Enables native Miniflux API (desktop) plus Fever and Google Reader APIs (phone).
  - Dracula-Sakura stylesheet applied idempotently to the owner's user via Miniflux API on each switch.
- **Linkding dropped:** Bookmarks live in the Obsidian vault (saved via web clipper); zero server component.
- **CalDAV tasks (Stalwart `services.stalwart`):** No new service. Stalwart's RFC 4791 CalDAV serves VTODO task lists; create a default task list during provisioning and document CalDAV protocol/endpoints only (`ADR-0011`). Verify VTODO behavior against the pinned Stalwart 1.x release and record in `## Outcome`.
- **Agent push notifications & desktop sync alerts (`ntfy` `desktop` user on `agents` & `alerts`):**
  - Because `ntfy` validates access tokens in plaintext (only passwords are bcrypt), `/vesper-cloud/secrets/ntfy/desktop_token` is stored as an SSM `SecureString` and delivered via `services.ntfy-sh.environmentFile = "/run/secrets/ntfy.env"` (`NTFY_AUTH_TOKENS`), never entering Git or `/nix/store`. The owner's secret manager holds the client's copy. The `desktop` user holds write-only access strictly on `agents` and `alerts` (covering both AI harness notifications and `rclone bisync` timer failure alerts) and is individually revocable; the owner's phone user has read access.
  - Convention: project-prefixed title; priorities `default` (done), `high` (needs input), `urgent` (failed); tags 🌙 `crescent_moon` (done), ❓ (needs input), 🦇 `bat` (failed); optional click URL.
- **Atuin sync server (`services.atuin`, `18.26.0`, VPN-only at `atuin.<domain>`):**
  - Verified in `nixos-26.11`: `services.atuin` uses its own local PostgreSQL database (`database.createLocally = true`, `postgresql:///atuin?host=/run/postgresql`) on the shared `postgresql_16` instance, backed up nightly via `pg_dumpall`.
  - `openRegistration = false` after initial owner account registration.
  - Shell history is end-to-end encrypted on clients; the Atuin encryption key lives only on devices, in the owner's secret manager, and in the offline escrow runbook (`ADR-0019` crypt-key escrow).
- **Weekly digest & unified Rust host binary (`vesperine`):**
  - The host Rust binary (narrowed in `ADR-0020` from `ADR-0018` C3) is named **`vesperine`** with three subcommands: `vesperine secrets` (SSM -> tmpfs `/run/secrets`), `vesperine digest` (weekly Sunday evening UTC Markdown summary to ntfy topic `digest` with 🌙 tag), and `vesperine motd` (dynamic ANSI login status).
  - Digest contents: last backup snapshot time/size + weekly `rustic`/`restic` verify result, `/` & `/srv` & `/nix/store` usage, wildcard & Stalwart cert expiry days, CloudWatch alarm states, Cost Explorer MTD cost & forecast highlighting AWS Marketplace / Bedrock (`H3`), S3 `BucketSizeBytes`, current NixOS generation & flake revision, and pending `flake.lock` PR status.
  - Read-only IAM additions on instance role: `ce:GetCostAndUsage`, `ce:GetCostForecast`, `cloudwatch:GetMetricData`, `cloudwatch:DescribeAlarms`.
- **Route 53 health checks (`VesperCloudHealthStack` in `us-east-1`):**
  - CDK provisions a dedicated lightweight `VesperCloudHealthStack` in `us-east-1` (where Route 53 publishes health-check CloudWatch metrics) owning three public health checks, CloudWatch alarms, and a `us-east-1` SNS topic subscribed to `alertEmail`: HTTPS `mail.<domain>/healthz/live` (unauthenticated Stalwart liveness probe allowlisted in Caddy), TCP `mail.<domain>:25`, and HTTPS `ntfy.<domain>/v1/health`.

### 4. Dracula-Sakura Theme & Host Identity (`vesperine`)

- **Single source of truth:** Pinned flake input `linux-setup = { url = "github:vixygrey/vixygrey-linux-setup"; flake = false; }` reading `theme/palette.json` (`bg #282a36`, `panel #323448`, `fg #f8f8f2`, `rose #ff9fe3`, `blush #ffc2ec`, `lilac #d4b2ff`, `mint #8af7cf`, `peach #ffcf93`, `red #ff7aa8`, `yellow #fff0a8`, `comment #8a88c7`). Every themed artifact is generated in Nix from this JSON; zero hard-coded colors.
- **Host name:** `networking.hostName = "vesperine"`; prefixes CloudWatch alarms (`vesperine-*`), ntfy titles, and WireGuard peer comments.
- **Themed surfaces:**
  - Admin shell via Home Manager reusing `dotfiles/.config/starship.toml`, `btop`, and `bat` Dracula-Sakura configs from the `linux-setup` flake input.
  - Dynamic ANSI MOTD via `vesperine motd` (🌙 header, service up/down in rose/red, backup age, disk usage, generation; no images).
  - Proxy static HTML error pages (`403`, `404`, `502`, maintenance) generated from `palette.json` with zero external assets.
  - Miniflux custom CSS generated from `palette.json`.
  - ntfy tag conventions (🌙 `crescent_moon`, 🦇 `bat`, ❓).
  - `soft-serve` welcome README banner and repo index.

### 5. Capacity & Instance Sizing (`NFR-RES-001`)

- Updated service memory caps total **~1.3 GB** across 9 native services (zero OCI containers): Proxy `64 MB`, Stalwart `384 MB`, `soft-serve` `64 MB`, `ntfy` `48 MB`, Blocky `160 MB`, Ente `museum` `192 MB`, PostgreSQL `256 MB`, Miniflux `64 MB`, Atuin `64 MB`.
- Phase 5 adds a **7-day production/staging sizing measurement**: if peak usage leaves at least `40%` headroom on `2 GB`, document the option to downsize from `t4g.medium` to `t4g.small`; otherwise stay on `t4g.medium`. Record the empirical result in `## Outcome`.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| Keep Forgejo | Web UI, built-in branch protection UI | ~6x RAM (~384 MB vs ~64 MB), web UI unneeded for single-owner private Git |
| `gitolite` instead of `soft-serve` | Native non-rewind branch rules simpler than a hook | Perl dependency, no SSH TUI or token HTTPS Git for mobile Obsidian |
| Two `soft-serve` instances to preserve public `D14` | Public secrets sync without VPN | Doubles config, ports, and backup complexity for minimal benefit when phone runs full-tunnel WG |
| Keep FreshRSS | SQLite simplicity | Only offers Google Reader/Fever compatibility APIs; desktop client prefers Miniflux native API |
| `nb` or Linkding for bookmarks | Dedicated bookmark CLI/web app | Duplicates the Obsidian vault (already synced via `soft-serve`) |

## Consequences

- **Smallest possible public attack surface:** Only Mail (`25/465/587/993`), HTTPS `443` (`mail.` & `ntfy.`), and WireGuard (`51820/udp`) face the internet. Public TCP `22` and TCP `80` are gone, and CT logs leak no internal subdomains.
- **VPN required for personal sync:** Git (secrets, Obsidian vault, `chezmoi`), Ente photo backup, Miniflux RSS, and Atuin history sync require WireGuard up; when the tunnel is down, clients fail cleanly and retry without public fallback.
- **100% native NixOS modules:** Dropping FreshRSS and Linkding removes the last OCI container requirements; `ADR-0018` C4 (`youki`) becomes N/A unless an OCI container is reintroduced later.
- **Shared PostgreSQL:** One pinned `postgresql_16` instance serves Ente, Miniflux, and Atuin (one `pg_dumpall` backup, one major-version upgrade procedure).
- **Single tested Rust host binary (`vesperine`):** Consolidates `secrets`, `digest`, and `motd` in `agent/`.
- **Cohesive theme without drift:** All colors derive from the pinned `vixygrey-linux-setup` `theme/palette.json` input.

## Outcome

- **2026-12-11 (Pre-deployment naming cutover):** Adopted witchy/occult identifiers across the repository and AWS stacks: repository and project renamed to `vesper-cloud` (`VesperCloud*` stacks/roles, `/vesper-cloud/*` SSM), host/admin/CLI binary named `vesperine`, and success/digest icon/tag set to `🌙` (`crescent_moon`), while retaining the Dracula-Sakura palette from `github:vixygrey/vixygrey-linux-setup`.

*(Pending verification items to record with dated evidence during Phases 2-5)*
- **Stalwart 1.x CalDAV VTODO support (§3 / §6.1):** Verify VTODO task creation and sync on the pinned Stalwart 1.x release.
- **TCP 80 omission (§1):** Confirm zero mail clients require plain HTTP autoconfig (reopen `80` for `301` redirect only if needed).
- **Ente Desktop direct S3 CORS (§4):** Confirm whether Electron desktop uploads require a single narrow CORS rule on `<bucket-prefix>-ente-photos`.
- **`soft-serve` HTTPS Git on Obsidian mobile (§3):** Confirm token-authenticated HTTPS Git push/pull through proxy `git.<domain>`.
- **7-day memory sizing measurement (§5 / T5.7):** Record peak RSS/swap across all 9 native services and whether `>= 40%` headroom exists on `2 GB` (`t4g.small` option vs staying on `t4g.medium`).
