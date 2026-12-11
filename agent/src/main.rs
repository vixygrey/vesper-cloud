mod digest;
mod motd;
mod notify;
mod secret;
mod secrets;

use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand};

#[derive(Parser, Debug)]
#[command(
    name = "vesperine",
    version,
    about = "Unified NixOS host helper for vesperine: SSM tmpfs secrets, weekly digest, and SSH MOTD"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Fetch SSM /vesper-cloud/secrets/* and write atomic 0400 files to tmpfs /run/secrets
    Secrets {
        /// SSM parameter prefix to fetch recursively with decryption
        #[arg(long, default_value = secrets::DEFAULT_SSM_PREFIX)]
        prefix: String,

        /// Destination tmpfs directory for rendered secret files
        #[arg(long, default_value = secrets::DEFAULT_OUTPUT_DIR)]
        output_dir: PathBuf,

        /// Skip chown (useful for non-root local testing)
        #[arg(long, default_value_t = false)]
        skip_chown: bool,
    },

    /// Gather host, backup, cert, CloudWatch, Cost Explorer, S3, and flake.lock status and post weekly digest to ntfy
    Digest {
        /// Loopback ntfy digest endpoint URL
        #[arg(long, default_value = digest::DEFAULT_DIGEST_NTFY_URL)]
        ntfy_url: String,

        /// Path to the loopback ntfy server token file
        #[arg(long, default_value = notify::DEFAULT_TOKEN_FILE)]
        token_file: PathBuf,

        /// Non-identifying S3 bucket prefix for CloudWatch BucketSizeBytes queries (e.g. vc-000000)
        #[arg(long, env = "VESPERINE_BUCKET_PREFIX", default_value = "")]
        bucket_prefix: String,

        /// GitHub owner/repo to check for open flake.lock update PRs
        #[arg(
            long,
            env = "VESPERINE_GITHUB_REPO",
            default_value = digest::DEFAULT_GITHUB_REPO
        )]
        github_repo: String,

        /// Directory containing backup-status.json, verify-status.json, and cert-status.json
        #[arg(long, default_value = digest::DEFAULT_STATE_DIR)]
        state_dir: PathBuf,

        /// Print rendered Markdown digest to stdout without posting to ntfy
        #[arg(long, default_value_t = false)]
        dry_run: bool,
    },

    /// Render the plain-ANSI Dracula-Sakura SSH login status banner
    Motd {
        /// Directory containing backup-status.json for last backup age
        #[arg(long, default_value = digest::DEFAULT_STATE_DIR)]
        state_dir: PathBuf,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();

    match cli.command {
        Commands::Secrets {
            prefix,
            output_dir,
            skip_chown,
        } => secrets::run_secrets(&prefix, &output_dir, skip_chown).await,
        Commands::Digest {
            ntfy_url,
            token_file,
            bucket_prefix,
            github_repo,
            state_dir,
            dry_run,
        } => {
            digest::run_digest(digest::DigestOptions {
                ntfy_url,
                token_file,
                bucket_prefix,
                github_repo,
                state_dir,
                dry_run,
            })
            .await
        }
        Commands::Motd { state_dir } => {
            let banner = motd::render_motd(&state_dir);
            print!("{banner}");
            Ok(())
        }
    }
}
