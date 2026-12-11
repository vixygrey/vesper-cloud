# ADR-0018: Prefer mature Rust components; adopt rustic and a Rust host agent; gate Ferron and youki

- **Status:** Accepted *(amended by [ADR-0020](0020-nixos-host.md): C3 host agent bundle/template/tag delivery and `host/manifest/binaries.toml` superseded by NixOS flake + `Selfhost-Switch`; C4 `youki` narrowed to optional remaining OCI containers; C1 `rustic` and C2 Ferron gate retained via Nix)*
- **Date:** 2026-12-11
- **Decision ID:** -
- **Related:** ADR-0017, ADR-0020; `FR-HOST-001`, `FR-HOST-002`, `FR-NET-004`, `NFR-SEC-003`, `NFR-SEC-005`, `NFR-BKP-001`; SDS §2.6-2.7, §3.1, §3.4-3.5, §4.1, §4.3, §5.1-5.2; OVERVIEW §6, §10, §11, §16

## Context

The operator prefers Rust components wherever a Rust implementation is mature enough not to weaken security, privacy, or operational reliability on a single-host self-hosted cloud gateway.

Current component inventory by implementation language:

- **Already Rust:** Stalwart (mail/JMAP/CalDAV/CardDAV), `netavark`, `aardvark-dns`, and the operator's Git-synced secret manager.
- **No mature Rust equivalent (staying as-is):** Forgejo (Go), Ente server/web (Go/TS), SFTPGo (Go), ntfy (Go), Syncthing (Go), Blocky (Go), FreshRSS (PHP), Linkding (Python), kernel WireGuard (C), and AWS CDK (TypeScript).
- **Candidates for Rust adoption:**
  1. `restic` (Go) -> **`rustic`** (Rust) for S3 backups.
  2. `Caddy` (Go) -> **`Ferron`** (Rust) for the public HTTPS reverse proxy.
  3. AWS CLI v2 (Python) + `envsubst` on the host -> **`vixygrey-agent`** (Rust static binary) for bundle fetch, strict template rendering, host fact discovery, CloudWatch metrics, and ntfy alerting.
  4. `crun` (C) -> **`youki`** (Rust) as the Podman OCI container runtime.

Because this is a privacy-first and security-first single-host system, language preference must never weaken an NFR, introduce an unverified supply-chain binary, or leave a critical component without a documented fallback.

Note on ADR numbering: `ADR-0017` was previously accepted for digest-pinned container updates via Renovate PRs, so this decision is recorded as `ADR-0018` and reconciled with `ADR-0017` (specifically, `podman-auto-update.timer` remains disabled).

## Decision

### 1. Rust Component Selection Policy

Adopt a Rust component only when all four conditions hold:

1. **Actively maintained:** active upstream development and security responsiveness.
2. **Verifiable pinned ARM64 artifact:** official pinned `aarch64` container digest (via `ADR-0017`) or pinned binary release recorded with its SHA-256 checksum in `host/manifest/binaries.toml` (`NFR-SEC-005`). Installation fails closed on checksum mismatch.
3. **Zero NFR regression:** satisfies every applicable `FR` and `NFR` without weakening firewall, VPN gating, log privacy, IAM least privilege, or backup durability.
4. **Recoverable fallback:** every adopted or gated component keeps a tested, documented rollback path.

### 2. Component Decisions (C1 through C4)

| ID | Change | Status | Fallback |
|---|---|---|---|
| **C1** | `restic` -> **`rustic`** for nightly S3 backups | **Adopt** | `restic` (same repository format; kept installed from apt for independent weekly `restic check`) |
| **C2** | `Caddy` -> **`Ferron`** reverse proxy | **Adopt if PoC passes** | `Caddy` (current implementation preserved as documented fallback in SDS Appendix A) |
| **C3** | AWS CLI v2 + `envsubst` on host -> **`vixygrey-agent`** (`agent/`) | **Adopt** | Bash `bootstrap.sh` retains OS/systemd/nftables orchestration; agent replaces only AWS and template/alert steps |
| **C4** | `crun` -> **`youki`** OCI container runtime | **Adopt if staging soak passes** | `crun` (remains Podman default until soak passes; per-container `PodmanArgs=--runtime=crun` override) |

### 3. Per-Component Requirements and Gates

- **C1 (`rustic` + independent `restic` verification):**
  - Nightly backups run via tool-neutral `backup.service` and `backup.timer` (`03:15 UTC`, `Persistent=true`, `systemd-inhibit --what=shutdown`) executing `rustic` with `/etc/rustic/vixygrey-server.toml` against `${bucketPrefix}-ec2-backups` using IMDSv2 instance-profile credentials (verify exact OpenDAL S3 backend syntax without static keys; stop and record in `## Outcome` if static keys would be required).
  - Keep `restic` installed from Ubuntu apt as an independent second implementation for the weekly `restic check --read-data-subset=5%` integrity verification against the shared repository format.
  - Keep `/vixygrey-server/restic/password` in SSM, never auto-run repository `init`, and alternate between `rustic` and `restic` during quarterly bare-metal restore drills.
- **C2 (`Ferron` reverse proxy, gated on 10-criterion PoC):**
  - Keep `Caddy` as the live reverse proxy until `Ferron` passes all 10 PoC criteria on a staging or throwaway host:
    1. Per-host, per-path IP allowlist returning `404` off-VPN (`not 10.8.0.0/24`) for admin paths on `git.`, `mail.`, `files.`, and `links.`, and public-path allowlist only on `mail.<domain>`.
    2. Client IP derived strictly from the TCP peer (spoofed `X-Forwarded-For` from the internet cannot satisfy `10.8.0.0/24`), with accurate forwarded headers to upstreams.
    3. Automated ACME HTTP-01 for every service hostname in `serviceHostnames`, persisting cert state under `/srv` across container restarts without re-issuance.
    4. Long-lived WebSocket/SSE streams for `ntfy` (>= 1 hour without drop) and streaming large uploads/downloads to Ente without whole-body memory buffering *(SFTPGo removed per ADR-0019)*.
    5. Permanent redirects (`301`) for `/.well-known/caldav` and `/.well-known/carddav` to Stalwart DAV paths.
    6. HTTP/3 (UDP 443) disabled to match the 8-port TCP-only firewall policy (unless UDP 443 is explicitly opened across Security Group, nftables, and `FR-INFRA-003`).
    7. Access logging disabled or IP-truncated (`NFR-PRIV-001`).
    8. Non-interactive config validation command exiting non-zero on error for GitHub Actions CI.
    9. Official multi-arch `linux/arm64` OCI image pinnable to exact version + `@sha256:...` (`ADR-0017`).
    10. Steady-state RSS <= 64 MB with all 10 hostnames configured (or explicit budget update in `NFR-RES-001`).
- **C3 (`vixygrey-agent` Rust host agent in `agent/`):**
  - Single static `aarch64-unknown-linux-musl` binary using `rustls` only (zero OpenSSL) and the AWS SDK for Rust.
  - Subcommands: `bundle fetch` (reads `/vixygrey-server/bundle/s3-uri` and `/vixygrey-server/bundle/sha256`, downloads, verifies SHA-256, extracts atomically to `/opt/vixygrey-server/host`), `secrets render` (paginated recursive decrypted `GetParametersByPath /vixygrey-server`, strict template engine rejecting undefined or non-allowlisted variables, atomic writes with explicit mode/owner, `0600 root:root` for secrets, writes `host.env`), `host facts` (resolves `PRIVATE_IP`, default-route `UPLINK_IFACE`, deterministic `/srv` EBS device path, and `HOSTED_ZONE_ID`), `metric put` (publishes `VixygreyServer/*` CloudWatch metrics), and `notify` (posts to loopback `http://127.0.0.1:2586/alerts` using the rendered bearer token).
  - Delivered without AWS CLI: LaunchTemplate enables `instanceMetadataTags: 'enabled'` and sets tags `VixygreyAgentUrl` and `VixygreyAgentSha256`. Constant UserData reads both tags via IMDSv2, downloads the pinned GitHub Release binary, verifies SHA-256 (failing closed on mismatch), and runs `vixygrey-agent bundle fetch` then `bootstrap.sh`.
  - Redacting `Debug` implementations ensure no secret values are ever logged.
  - Cargo CI enforces `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`, `cargo deny check`, `cargo audit`, and reproducible tagged `aarch64-unknown-linux-musl` releases.
- **C4 (`youki` OCI runtime, gated on 7-day Phase 5 staging soak):**
  - Installed via `host/manifest/binaries.toml` (`NFR-SEC-005`). `crun` stays the Podman default until the staging soak passes all 5 criteria:
    1. Every Quadlet unit starts cleanly under Quadlet's systemd cgroup manager on cgroup v2.
    2. `--memory` caps, `NoNewPrivileges`, `DropCapability=ALL`, and `ReadOnly=true` are enforced (verified via `podman inspect` and boundary probes).
    3. Digest-pinned Quadlet image upgrades and systemd service restart/rollback via `scripts/deploy-host.sh` and `bootstrap.sh` work cleanly (`podman auto-update` remains disabled per `ADR-0017`).
    4. 7-day soak with all 12 services active shows zero restart loops and no additional OOM kills compared to `crun`.
    5. Container startup latency and memory overhead stay within a small, documented margin of `crun`.
  - Any service incompatible with `youki` receives a documented `PodmanArgs=--runtime=crun` override.

## Alternatives considered

- **Keep all Go/Python/C host tools as-is:** Lowest short-term effort, but leaves Python AWS CLI v2 on the host (larger attack surface and PGP-keyserver bootstrap dependency) and keeps shell `envsubst` rendering where undefined variables silently expand to empty strings.
- **Replace every service with Rust equivalents regardless of maturity:** Rejected. Early-stage Rust replacements for Blocky, FreshRSS, Linkding, or Forgejo lack maturity or feature parity and would directly violate the security-first and no-workarounds principles.

## Consequences

- Two backup binaries (`rustic` from manifest + `restic` from apt) are installed on the host, providing independent cross-implementation integrity verification on a shared repository format.
- The repository gains a Rust workspace (`agent/`), a pinned binary manifest (`host/manifest/binaries.toml`), Cargo security/lint CI checks (`clippy`, `cargo-deny`, `cargo-audit`), and a reproducible ARM64 release workflow.
- Non-apt binary updates and Cargo crates are tracked by Renovate PRs under the same conventional commit and CI gates.
- Ferron (C2) and `youki` (C4) cannot enter production until their empirical PoC and soak gates pass and are recorded below.

## Outcome

### 2026-12-11: C1 (`rustic` + OpenDAL S3 IMDSv2 Verification, T2.5.4)

- **Result:** **Verified / Adopted (zero static IAM keys required).**
- **Evidence:**
  - Audited `rustic v0.12.0` (`Cargo.lock`: `opendal v0.59.5`, `rustic_backend v0.8.0`) and upstream `apache/opendal v0.59.5` (`core/services/s3/src/{config,backend}.rs`).
  - `opendal-service-s3` builds `reqsign_aws_v4::DefaultCredentialProvider::builder()` with `disable_ec2_metadata = false` by default (`builder.no_imds()` is only called when `disable_ec2_metadata = true`). Omitting `access_key_id` and `secret_access_key` in `[repository.options]` authenticates automatically via EC2 IMDSv2 instance-profile credentials.
  - Verified `host/config/rustic/vixygrey-server.toml.tmpl` directly against the official `rustic v0.12.0` binary (`rustic -P <profile> show-config` exited `0` with zero unknown fields under `deny_unknown_fields`, and a full `init` -> `backup` -> `snapshots` -> `forget` (`prune = true`) -> `check --read-data` round-trip exited `0`).
  - Ubuntu apt `restic` remains installed for independent weekly `restic check --read-data-subset=5%` verification against the shared repository format.

### 2026-12-11: C2 (Ferron `2.8.1` Reverse Proxy 10-Criterion PoC Gate, T2.5.5)

- **Result:** **Gate failed on Criterion 8 (9/10 passed, 1/10 failed). Retain `Caddy` (`caddy:2.11.9-alpine`) as the active reverse proxy.**
- **Target tested:** Official Ferron `2.8.1` release (`8ac3f138f1a37c2c18bb74338d718e06946dcb83`, `ferron-2.8.1-aarch64-apple-darwin` binary + upstream `ferron/src/setup/cli.rs` + Docker Hub multi-arch manifest `docker.io/ferronserver/ferron:2.8.1`).
- **Criterion-by-criterion evidence:**
  1. **Per-host, per-path IP allowlist (`404` off-VPN): PASS (with authoring caveat).** Live requests from `127.0.0.1` against `10.8.0.0/24` allowlist returned `404` for `git./admin`, `git./-/admin`, `mail./admin`, `files./web/admin`, `files./api/v2/users`, and `links./admin`, while returning `200` for public paths (`git./user/repo`, `mail./jmap`, `files./webdav/test`, `links./bookmarks`) and `200` on admin paths when the allowlist matched the client CIDR (`127.0.0.0/8`). *Security caveat observed:* placing `status 404` inside nested `if` blocks while keeping `proxy` at the vhost top level silently bypassed `status 404` and proxied `/admin` with HTTP `200`; enforcement required a combined `condition` block with mutually exclusive `if` / `if_not` around `proxy`.
  2. **TCP-peer client IP (ignores spoofed `X-Forwarded-For`) + upstream forwarded header: PASS.** `trust_x_forwarded_for` defaults to `#false`. Spoofed `X-Forwarded-For: 10.8.0.2` on `git./admin` and `mail./admin` still returned `404`. Spoofed `X-Forwarded-For: 203.0.113.99` on `mail./jmap` delivered `X-Forwarded-For: 127.0.0.1` to the backend via `proxy_request_header_replace "X-Forwarded-For" "{client_ip}"`.
  3. **Automated ACME HTTP-01 with `/srv` cache persistence: PASS (config/docs verified).** Supports `auto_tls #true`, `auto_tls_challenge "http-01"` (must override the `tls-alpn-01` default), `auto_tls_contact`, and `auto_tls_cache "/var/cache/ferron-acme"`.
  4. **Long-lived SSE streams and unbuffered uploads: PASS.** A 5-second SSE stream through `ntfy.` with `timeout 2000` delivered all 5/5 ticks without connection reset (`timeout` governs response-header acquisition, not open SSE body streaming); `buffer_request` and `buffer_response` both default to `#null` (unbuffered streaming).
  5. **Permanent `301` CalDAV/CardDAV redirects: PASS.** `status 301 url="/.well-known/caldav" location="/dav/cal/"` and `status 301 url="/.well-known/carddav" location="/dav/card/"` returned HTTP `301` with exact `Location` headers.
  6. **HTTP/3 disabled: PASS.** `protocols "h1" "h2"` omits `"h3"` (also the default).
  7. **Access logs disabled (`NFR-PRIV-001`): PASS.** Omitting the `log` directive leaves HTTP access logging disabled.
  8. **Non-interactive offline config validation command for CI: FAIL.** Audited `ferron/src/setup/cli.rs` (tag `2.8.1`) and probed the `ferron 2.8.1` binary directly: `FerronArgs` supports only `-c/--config`, `--config-string`, `--config-adapter`, `--module-config`, `-V/--version`, and `serve`. Flags `--validate`, `--test`, `-t`, `--check`, and subcommand `validate` all exit `2` (`unexpected argument` / `unrecognized subcommand`). Running `ferron -c <file>` starts the live server and binds TCP sockets instead of performing an offline validation check (unlike `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`). Per the no-workarounds policy in `AGENTS.md`, wrapping a live server startup with `timeout` is rejected.
  9. **Official pinned `linux/arm64` OCI image: PASS.** `docker.io/ferronserver/ferron:2.8.1@sha256:409ea07cba061e2486e19a55756aeef59b5453951fc5972381013145664dec7b` (`linux/arm64` digest `sha256:6fe01438eca61bfdc5d380ba73ab1b447779342f52e62628cf3fa785a5850161`), distroless non-root (`gcr.io/distroless/static-debian13:nonroot`).
  10. **Steady-state RSS <= 64 MB across all 10 hostnames: PASS.** Measured `13.73 MB` steady-state RSS (`15.84 MB` post-load) with all 10 hostnames configured.
- **Re-evaluation trigger:** Re-run the C2 gate once an upstream Ferron release adds an official non-interactive config validation command (e.g., `ferron --validate` or `ferron validate`) and verify live ACME HTTP-01 renewal on staging.

### 2026-12-11: C4 (`youki` OCI Container Runtime Evaluation)

- **Result:** **Not Applicable (closed per `ADR-0020` and `ADR-0021`).**
- **Evidence:** With `ADR-0020` migrating the host to flake-defined NixOS and `ADR-0021` consolidating all 9 host services onto native `nixos-26.11` modules (zero OCI containers deployed), there are no container workloads to soak under `youki`. Re-open C4 only if an OCI container service is introduced later.
